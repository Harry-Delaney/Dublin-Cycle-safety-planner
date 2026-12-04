// Details of the logged-in user, passed in from the Django page
const config = JSON.parse(document.getElementById('map-config').textContent);

// The map opens centred on Dublin city centre
const DUBLIN_CENTRE = [53.3498, -6.2603];

// Colour for each hazard type, used for the pins and the dots in the filters
const HAZARD_COLORS = {
    pothole: '#e67e22',
    poor_visibility: '#8e44ad',
    dangerous_junction: '#e74c3c',
    obstruction: '#d4ac0d',
    other: '#7f8c8d'
};

// Colour for each type of cycle lane
const LANE_COLORS = {
    segregated: '#1e8449',
    painted: '#2e86c1',
    shared: '#7d3c98',
    greenway: '#17a589',
    other: '#95a5a6'
};

// Create the map at zoom level 13
const map = L.map('map').setView(DUBLIN_CENTRE, 13);

// Background maps: OpenStreetMap by default, or CyclOSM, a free OpenStreetMap style that
// highlights cycle routes. Neither needs an API key.
const osmLayer = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    maxZoom: 19
});

const cyclosmLayer = L.tileLayer('https://{s}.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png', {
    attribution: '<a href="https://www.cyclosm.org">CyclOSM</a> | &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    subdomains: 'abc',
    maxZoom: 20
});

osmLayer.addTo(map);

// Map layers. Areas sit under lanes, and lanes under the markers.
// Each layer can be switched on or off from the control in the top right.
map.createPane('areasPane').style.zIndex = 350;
map.createPane('lanesPane').style.zIndex = 380;
// Danger zones sit under the lanes; the at-risk lane highlights sit on top of them
map.createPane('dangerZonesPane').style.zIndex = 370;
map.createPane('atRiskLanesPane').style.zIndex = 390;

const layers = {
    areas: L.layerGroup().addTo(map),
    lanes: L.layerGroup().addTo(map),
    stations: L.layerGroup().addTo(map),
    hazards: L.layerGroup().addTo(map),
    dangerZones: L.layerGroup()  // Off until switched on
};

L.control.layers(
    {
        'OpenStreetMap': osmLayer,
        'CyclOSM (cycling)': cyclosmLayer
    },
    {
        'Bike stations': layers.stations,
        'Hazard reports': layers.hazards,
        'Cycle lanes': layers.lanes,
        'Hazards per area': layers.areas,
        'Danger zones': layers.dangerZones
    }
).addTo(map);

// Search results (circles, rings and lines) go on their own layer so they're easy to clear
const proximityLayer = L.featureGroup().addTo(map);
let pendingMarker = null;

// The features currently on the map, used for the counts and the exports
const current = { stations: [], hazards: [], lanes: [], areas: [] };
let areasGeoJson = null;

// What a click on the map does: nothing, nearest bikes, hazards nearby, or report a hazard
let clickMode = null;
let pendingLocation = null;
let editingHazardId = null;

// Shows or hides the "Loading data..." box over the map
function showLoading(show) {
    document.getElementById('loading').style.display = show ? 'block' : 'none';
}

// Helpers: make user text safe to show, format distances, and pick colours for stations and areas
function escapeHtml(value) {
    const div = document.createElement('div');
    div.textContent = value ?? '';
    return div.innerHTML;
}

// e.g. 850 becomes "850 m" and 1500 becomes "1.5 km"
function formatDistance(metres) {
    return metres < 1000 ? `${Math.round(metres)} m` : `${(metres / 1000).toFixed(1)} km`;
}

// Red when empty, orange for 1-2 bikes, green for 3 or more
function getStationColor(availableBikes) {
    if (availableBikes === 0) return '#e74c3c';
    if (availableBikes < 3) return '#f39c12';
    return '#27ae60';
}

// Hazard counts where the area colour changes (also used to build the legend)
const AREA_GRADES = [0, 1, 5, 10, 20];

function getAreaColor(hazardCount) {
    return hazardCount >= 20 ? '#bd0026' :
           hazardCount >= 10 ? '#f03b20' :
           hazardCount >= 5  ? '#fd8d3c' :
           hazardCount >= 1  ? '#fecc5c' :
                               '#ffffb2';
}

// Saves data as a file by making a temporary download link and clicking it
function downloadJson(data, filename) {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

// Sending changes to the API. Every change needs the CSRF token from the cookie,
// and if the API rejects it, its error message is shown to the user.
function getCookie(name) {
    let cookieValue = null;
    if (document.cookie && document.cookie !== '') {
        const cookies = document.cookie.split(';');
        for (let i = 0; i < cookies.length; i++) {
            const cookie = cookies[i].trim();
            if (cookie.substring(0, name.length + 1) === (name + '=')) {
                cookieValue = decodeURIComponent(cookie.substring(name.length + 1));
                break;
            }
        }
    }
    return cookieValue;
}

// All API URLs start here, so a new API version is a one-line change
const API_BASE = '/api/v1';

// Turns an API error body into a message for the user. Every error has the shape
// {"error": {"code", "message", "details"}}; for invalid data, details lists the fields,
// e.g. "hazard_type: "lava" is not a valid choice."
function apiErrorMessage(data, status) {
    const error = data && data.error;
    if (!error || !error.message) return `Request failed (${status})`;
    const details = error.details;
    if (error.code === 'invalid' && details && typeof details === 'object') {
        return Object.entries(details)
            .map(([field, problems]) => `${field}: ${[].concat(problems).join(' ')}`)
            .join('\n');
    }
    return error.message;
}

// Loads GeoJSON from the API. Each filter becomes a URL option, e.g. ?hazard_type=pothole
// An AbortController signal can be passed to cancel the request.
async function fetchFeatures(path, filters = {}, signal = undefined) {
    const params = new URLSearchParams();
    Object.entries(filters).forEach(([key, value]) => {
        if (Array.isArray(value)) {
            value.forEach(item => params.append(key, item));
        } else if (value !== '' && value !== null && value !== undefined) {
            params.append(key, value);
        }
    });

    const response = await fetch(`${API_BASE}${path}?${params}`, { signal });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
        throw new Error(apiErrorMessage(data, response.status));
    }
    return data.features || [];
}

// Sends a new, edited or deleted hazard to the API (POST, PATCH or DELETE)
async function sendJson(method, path, body) {
    const response = await fetch(`${API_BASE}${path}`, {
        method,
        headers: {
            'Content-Type': 'application/json',
            'X-CSRFToken': getCookie('csrftoken')
        },
        body: body ? JSON.stringify(body) : undefined
    });
    if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(apiErrorMessage(data, response.status));
    }
    return response.status === 204 ? null : response.json();
}

// Each load function asks the API for one layer, keeps the result and draws it on the map
async function loadStations(filters = {}) {
    current.stations = await fetchFeatures('/stations/', filters);
    displayStations(current.stations);
}

async function loadHazards(filters = {}) {
    const { nearLanes, distance, ...params } = filters;

    // No types ticked means no hazards. The near-lanes filter has its own API endpoint.
    if (params.hazard_type && params.hazard_type.length === 0) {
        current.hazards = [];
    } else if (nearLanes) {
        current.hazards = await fetchFeatures('/hazards/near_lanes/', { ...params, distance });
    } else {
        current.hazards = await fetchFeatures('/hazards/', params);
    }
    displayHazards(current.hazards);
}

async function loadLanes(filters = {}) {
    current.lanes = await fetchFeatures('/lanes/', filters);
    displayLanes(current.lanes);
}

async function loadAreas() {
    current.areas = await fetchFeatures('/areas/hazard_counts/');
    displayAreas(current.areas);
}

// Drawing the layers: stations as coloured dots, hazards as pins, lanes as coloured lines
function stationPopup(props) {
    return `
        <div>
            <h6>🚲 ${escapeHtml(props.name)}</h6>
            <p class="mb-1"><strong>Bikes:</strong> ${props.available_bikes} / ${props.capacity}</p>
            <p class="mb-1"><strong>Free stands:</strong> ${props.available_stands}</p>
            ${props.distance_m != null ? `<p class="mb-1"><strong>Distance:</strong> ${formatDistance(props.distance_m)}</p>` : ''}
            ${props.last_updated ? `<p class="mb-0 small text-muted">Updated ${new Date(props.last_updated).toLocaleString()}</p>` : ''}
        </div>
    `;
}

// Stations are dots coloured by how many bikes are available
function displayStations(stations) {
    layers.stations.clearLayers();

    L.geoJSON(stations, {
        pointToLayer: (feature, latlng) => L.circleMarker(latlng, {
            radius: 7,
            fillColor: getStationColor(feature.properties.available_bikes),
            color: '#ffffff',
            weight: 2,
            opacity: 1,
            fillOpacity: 0.9
        }),
        onEachFeature: (feature, layer) => layer.bindPopup(stationPopup(feature.properties))
    }).addTo(layers.stations);
}

// Hazard popups show the details, plus Edit and Delete buttons for the person who reported it
function canEditHazard(props) {
    return config.isAuthenticated && (config.isStaff || props.reported_by === config.username);
}

function hazardPopup(hazard) {
    const props = hazard.properties;
    const el = document.createElement('div');
    el.innerHTML = `
        <h6>⚠️ ${escapeHtml(props.hazard_type_display)}</h6>
        ${props.description ? `<p class="mb-1">${escapeHtml(props.description)}</p>` : ''}
        <p class="mb-0 small text-muted">
            Reported ${new Date(props.created_at).toLocaleDateString()}
            ${props.reported_by ? `by ${escapeHtml(props.reported_by)}` : ''}
        </p>
    `;

    if (canEditHazard(props)) {
        const buttons = document.createElement('div');
        buttons.className = 'd-flex gap-2 mt-2';
        buttons.innerHTML = `
            <button type="button" class="btn btn-sm btn-outline-primary">Edit</button>
            <button type="button" class="btn btn-sm btn-outline-danger">Delete</button>
        `;
        const [editButton, deleteButton] = buttons.querySelectorAll('button');
        editButton.addEventListener('click', () => openHazardForm(hazard));
        deleteButton.addEventListener('click', () => deleteHazard(hazard.id));
        el.appendChild(buttons);
    }
    return el;
}

// A coloured pin with a "!" for each hazard type
function hazardIcon(hazardType) {
    const color = HAZARD_COLORS[hazardType] || HAZARD_COLORS.other;
    return L.divIcon({
        className: '',
        html: `<div class="hazard-icon" style="background:${color}"><span>!</span></div>`,
        iconSize: [24, 24],
        iconAnchor: [12, 24],
        popupAnchor: [0, -24]
    });
}

// Hazards are pins; the title is read out by screen readers
function displayHazards(hazards) {
    layers.hazards.clearLayers();

    L.geoJSON(hazards, {
        pointToLayer: (feature, latlng) => L.marker(latlng, {
            icon: hazardIcon(feature.properties.hazard_type),
            title: `${feature.properties.hazard_type_display} hazard`
        }),
        onEachFeature: (feature, layer) => layer.bindPopup(() => hazardPopup(feature))
    }).addTo(layers.hazards);
}

// Lanes are drawn in their own pane so they sit above the areas
function displayLanes(lanes) {
    layers.lanes.clearLayers();

    L.geoJSON(lanes, {
        pane: 'lanesPane',
        style: feature => ({
            color: LANE_COLORS[feature.properties.lane_type] || LANE_COLORS.other,
            weight: 4,
            opacity: 0.85
        }),
        onEachFeature: (feature, layer) => {
            const props = feature.properties;
            layer.bindPopup(`
                <div>
                    <h6>${escapeHtml(props.name || 'Cycle lane')}</h6>
                    <p class="mb-0"><strong>Type:</strong> ${escapeHtml(props.lane_type_display)}</p>
                </div>
            `);
        }
    }).addTo(layers.lanes);
}

// Areas are coloured by how many hazards they contain. Hovering highlights an area and
// shows its count in the info box (top right); clicking zooms in. The legend explains the colours.
function areaStyle(feature) {
    return {
        fillColor: getAreaColor(feature.properties.hazard_count),
        weight: 2,
        opacity: 1,
        color: 'white',
        dashArray: '3',
        fillOpacity: 0.5
    };
}

// Remembers the outlined area, so a missed mouseout on a fast move can't leave an outline behind
let highlightedArea = null;

function clearHighlight() {
    if (highlightedArea && areasGeoJson) areasGeoJson.resetStyle(highlightedArea);
    highlightedArea = null;
    info.update();
}

function highlightFeature(e) {
    const layer = e.target;
    if (highlightedArea && highlightedArea !== layer) clearHighlight();
    highlightedArea = layer;
    layer.setStyle({
        weight: 4,
        color: '#666',
        dashArray: '',
        fillOpacity: 0.7
    });
    layer.bringToFront();
    info.update(layer.feature.properties);
}

function resetHighlight() {
    clearHighlight();
}

// Clicking an area zooms to it, unless a search or report is in progress
function zoomToFeature(e) {
    if (clickMode) return;
    map.fitBounds(e.target.getBounds());
}

function displayAreas(areas) {
    highlightedArea = null;
    layers.areas.clearLayers();

    areasGeoJson = L.geoJSON(areas, {
        pane: 'areasPane',
        style: areaStyle,
        onEachFeature: (feature, layer) => {
            layer.on({
                mouseover: highlightFeature,
                mouseout: resetHighlight,
                click: zoomToFeature
            });
        }
    }).addTo(layers.areas);
}

// Danger zones: a red circle around each hazard, plus a red outline on every lane that
// passes through one. Both come from the API for the chosen radius (10, 25 or 50 m).
const DANGER_COLOR = '#c0392b';
let dangerZonesRequest = null;

async function loadDangerZones() {
    const status = document.getElementById('danger-zones-status');
    const buffer = document.getElementById('danger-zone-buffer').value;

    // Cancel the last request if the radius is changed before it finishes
    if (dangerZonesRequest) dangerZonesRequest.abort();
    dangerZonesRequest = new AbortController();
    const signal = dangerZonesRequest.signal;

    status.textContent = 'Loading danger zones…';
    try {
        const [zones, lanes] = await Promise.all([
            fetchFeatures('/hazards/danger_zones/', { buffer }, signal),
            fetchFeatures('/lanes/at_risk/', { buffer }, signal)
        ]);
        displayDangerZones(zones, lanes);
        status.textContent = `${zones.length} danger zone${zones.length === 1 ? '' : 's'} of ${buffer} m, ` +
            `${lanes.length} lane${lanes.length === 1 ? '' : 's'} at risk.`;
    } catch (error) {
        if (error.name === 'AbortError') return;
        status.textContent = `Could not load danger zones: ${error.message}`;
    }
}

function displayDangerZones(zones, lanes) {
    layers.dangerZones.clearLayers();

    L.geoJSON(zones, {
        pane: 'dangerZonesPane',
        style: { color: DANGER_COLOR, weight: 1, fillColor: DANGER_COLOR, fillOpacity: 0.3 },
        onEachFeature: (feature, layer) => layer.bindPopup(`
            <div>
                <h6>🚧 Danger zone</h6>
                <p class="mb-0">${escapeHtml(feature.properties.hazard_type_display)}</p>
            </div>
        `)
    }).addTo(layers.dangerZones);

    L.geoJSON(lanes, {
        pane: 'atRiskLanesPane',
        style: { color: DANGER_COLOR, weight: 7, opacity: 0.9 },
        onEachFeature: (feature, layer) => layer.bindPopup(`
            <div>
                <h6>${escapeHtml(feature.properties.name || 'Cycle lane')}</h6>
                <p class="mb-0"><strong>At risk:</strong> passes through a danger zone</p>
            </div>
        `)
    }).addTo(layers.dangerZones);
}

// The side panel tick box adds or removes the layer; the layer control does the same.
// Either way, overlayadd/overlayremove keep the tick box in step and load the data.
function toggleDangerZones(show) {
    if (show && !map.hasLayer(layers.dangerZones)) map.addLayer(layers.dangerZones);
    if (!show && map.hasLayer(layers.dangerZones)) map.removeLayer(layers.dangerZones);
}

map.on('overlayadd', e => {
    if (e.layer !== layers.dangerZones) return;
    document.getElementById('danger-zones-toggle').checked = true;
    loadDangerZones();
});

map.on('overlayremove', e => {
    if (e.layer !== layers.dangerZones) return;
    document.getElementById('danger-zones-toggle').checked = false;
    document.getElementById('danger-zones-status').textContent = 'Danger zones hidden.';
});

// Info box (top right) showing the hovered area's hazards and km of cycle lane
const info = L.control();

info.onAdd = function () {
    this._div = L.DomUtil.create('div', 'info');
    this.update();
    return this._div;
};

info.update = function (props) {
    this._div.innerHTML = '<h4>Hazards per area</h4>' + (props
        ? `<b>${escapeHtml(props.name)}</b><br>${props.hazard_count} hazard${props.hazard_count === 1 ? '' : 's'} reported` +
          `<br>${props.lane_length_km} km of cycle lane`
        : 'Hover over an area');
};

info.addTo(map);

// Clear the outline when the mouse leaves the map, and only show the info box
// while the areas layer is switched on
map.on('mouseout', clearHighlight);
map.on('overlayadd', e => { if (e.layer === layers.areas) info.addTo(map); });
map.on('overlayremove', e => { if (e.layer === layers.areas) info.remove(); });

// Legend (bottom right) explaining the area, station and lane colours
const legend = L.control({ position: 'bottomright' });

legend.onAdd = function () {
    const div = L.DomUtil.create('div', 'info legend');

    let html = '<h4>Hazards per area</h4>';
    for (let i = 0; i < AREA_GRADES.length; i++) {
        const from = AREA_GRADES[i];
        const to = AREA_GRADES[i + 1] - 1;
        const label = AREA_GRADES[i + 1] === undefined ? `${from}+` : from === to ? `${from}` : `${from}&ndash;${to}`;
        html += `<i style="background:${getAreaColor(from)}"></i> ${label}<br>`;
    }

    html += '<h4>Bike stations</h4>';
    html += `<i style="background:${getStationColor(5)}"></i> 3+ bikes<br>`;
    html += `<i style="background:${getStationColor(1)}"></i> 1&ndash;2 bikes<br>`;
    html += `<i style="background:${getStationColor(0)}"></i> Empty<br>`;

    html += '<h4>Cycle lanes</h4>';
    [['segregated', 'Segregated'], ['painted', 'Painted'], ['shared', 'Shared / bus'], ['greenway', 'Greenway']]
        .forEach(([type, label]) => {
            html += `<i class="line" style="background:${LANE_COLORS[type]}"></i> ${label}<br>`;
        });

    html += '<h4>Danger zones</h4>';
    html += `<i style="background:${DANGER_COLOR};opacity:0.5"></i> Zone around a hazard<br>`;
    html += `<i class="line" style="background:${DANGER_COLOR}"></i> Lane at risk<br>`;

    div.innerHTML = html;
    return div;
};

legend.addTo(map);

// Updates the counts in the strip above the map
function updateResultsSummary() {
    const bikes = current.stations.reduce((sum, s) => sum + (s.properties.available_bikes || 0), 0);
    document.getElementById('stations-count').textContent = current.stations.length;
    document.getElementById('bikes-count').textContent = bikes.toLocaleString();
    document.getElementById('hazards-count').textContent = current.hazards.length;
    document.getElementById('lanes-count').textContent = current.lanes.length;
}

// Reads the filter options from the side panel
function getCurrentFilters() {
    const hazardTypes = [...document.querySelectorAll('.hazard-type-filter:checked')].map(el => el.value);

    return {
        stations: {
            has_bikes: document.getElementById('stations-has-bikes').checked ? 'true' : ''
        },
        hazards: {
            hazard_type: hazardTypes,
            nearLanes: document.getElementById('hazards-near-lanes').checked,
            distance: document.getElementById('near-lanes-distance').value || 50
        },
        lanes: {
            lane_type: document.getElementById('lane-type-filter').value
        }
    };
}

// Reloads every layer with the current filters, all at the same time
async function applyFilters() {
    showLoading(true);

    try {
        const filters = getCurrentFilters();
        await Promise.all([
            loadStations(filters.stations),
            loadHazards(filters.hazards),
            loadLanes(filters.lanes),
            loadAreas()
        ]);
        updateResultsSummary();
    } catch (error) {
        console.error('Error loading map data:', error);
        alert(`Error loading map data: ${error.message}`);
    } finally {
        showLoading(false);
    }
}

// Resets the filters to their defaults and reloads the map
function clearFilters() {
    document.querySelectorAll('.hazard-type-filter').forEach(el => { el.checked = true; });
    document.getElementById('hazards-near-lanes').checked = false;
    document.getElementById('near-lanes-distance').value = 50;
    document.getElementById('lane-type-filter').value = '';
    document.getElementById('stations-has-bikes').checked = false;
    applyFilters();
}

// The search, report and route buttons choose what a map click does.
// A banner at the top of the map shows the current mode, and Esc cancels it.
// Each change is announced with a "clickmodechange" event so routes.js can keep in step.
const MODE_BUTTONS = { nearest: 'nearest-search-btn', radius: 'radius-search-btn', route: 'route-mode-btn' };

function setClickMode(mode) {
    clickMode = mode;
    document.getElementById('radius-control').classList.toggle('d-none', mode !== 'radius');
    Object.entries(MODE_BUTTONS).forEach(([name, id]) => {
        const button = document.getElementById(id);
        if (!button) return;
        button.classList.toggle('active', mode === name);
        button.setAttribute('aria-pressed', mode === name);
    });
    map.getContainer().classList.toggle('picking', mode !== null);

    const hint = document.getElementById('map-hint');
    const messages = {
        nearest: 'Click the map to find the nearest bikes, or press Enter on the map to use its centre (Esc to stop)',
        radius: 'Click the map to find hazards nearby, or press Enter on the map to use its centre (Esc to stop)',
        report: 'Click the map where the hazard is, or press Enter on the map to use its centre (Esc to cancel)'
    };
    hint.textContent = messages[mode] || '';
    hint.style.display = mode ? 'block' : 'none';
    document.dispatchEvent(new CustomEvent('clickmodechange', { detail: { mode } }));
}

// Clicking the same button again switches the mode off
function toggleClickMode(mode) {
    setClickMode(clickMode === mode ? null : mode);
}

// A map click either opens the report form or runs the selected search.
// Route mode clicks are handled by routes.js.
map.on('click', e => {
    if (!clickMode || clickMode === 'route') return;
    map.closePopup();

    if (clickMode === 'report') {
        setClickMode(null);
        openHazardForm(null, e.latlng);
    } else {
        runProximitySearch(e.latlng, clickMode);
    }
});

// Runs "nearest bikes" or "hazards nearby" from a point. The radius is checked first.
async function runProximitySearch(latlng, mode) {
    const isRadiusSearch = mode === 'radius';
    const radius = Number(document.getElementById('radius-input').value);
    const status = document.getElementById('proximity-status');

    if (isRadiusSearch && (!Number.isFinite(radius) || radius <= 0 || radius > 5000)) {
        status.textContent = 'Enter a radius greater than 0 and no more than 5000 m.';
        return;
    }

    status.textContent = 'Searching…';
    clearProximityResults();
    L.marker(latlng).bindTooltip('Search point').addTo(proximityLayer);

    try {
        const params = { lat: latlng.lat.toFixed(6), lng: latlng.lng.toFixed(6) };
        let features;
        let heading;

        if (isRadiusSearch) {
            features = await fetchFeatures('/hazards/nearby/', {
                ...params,
                distance: radius,
                hazard_type: getCurrentFilters().hazards.hazard_type
            });
            heading = `${features.length} hazard${features.length === 1 ? '' : 's'} within ${radius} m`;
            L.circle(latlng, { radius, color: '#198754', fillOpacity: 0.08 }).addTo(proximityLayer);
        } else {
            features = await fetchFeatures('/stations/nearest/', { ...params, has_bikes: 'true', limit: 5 });
            heading = features.length ? `${features.length} nearest stations with bikes` : 'No stations with bikes found';
        }

        showProximityResults(latlng, features, heading, isRadiusSearch);
        map.fitBounds(proximityLayer.getBounds(), { padding: [30, 30], maxZoom: 16 });
        status.textContent = 'Search complete.';
    } catch (error) {
        status.textContent = error.message;
    }
}

// Lists the results in the side panel and draws a ring and dashed line to each one.
// Clicking a result in the list zooms to it.
function showProximityResults(searchLatLng, features, heading, isRadiusSearch) {
    const results = document.getElementById('proximity-results');
    const title = document.createElement('strong');
    title.className = 'small mb-1';
    title.textContent = heading;
    results.append(title);

    features.forEach((feature, i) => {
        const [lng, lat] = feature.geometry.coordinates;
        const props = feature.properties;

        L.polyline([searchLatLng, [lat, lng]], { color: '#2c3e50', weight: 2, dashArray: '6 6' }).addTo(proximityLayer);
        const ring = L.circleMarker([lat, lng], { radius: 12, color: '#2c3e50', weight: 3, fill: false })
            .bindPopup(isRadiusSearch ? () => hazardPopup(feature) : stationPopup(props))
            .addTo(proximityLayer);

        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'list-group-item list-group-item-action small';
        item.textContent = isRadiusSearch
            ? `${i + 1}. ${props.hazard_type_display} — ${formatDistance(props.distance_m)}`
            : `${i + 1}. ${props.name} — ${formatDistance(props.distance_m)}, ${props.available_bikes} bikes`;
        item.addEventListener('click', () => {
            map.setView([lat, lng], 17);
            ring.openPopup();
        });
        results.append(item);
    });
}

// Removes the last search from the map and the side panel
function clearProximityResults() {
    proximityLayer.clearLayers();
    document.getElementById('proximity-results').replaceChildren();
}

// "Use my location": the browser finds where you are, then the selected search runs from there
function locateUser() {
    document.getElementById('proximity-status').textContent = 'Finding your location…';
    map.locate({ enableHighAccuracy: true });
}

map.on('locationfound', e => {
    runProximitySearch(e.latlng, clickMode === 'radius' ? 'radius' : 'nearest');
});

map.on('locationerror', e => {
    document.getElementById('proximity-status').textContent =
        `Could not get your location (${e.message}). Choose a search and click the map instead.`;
});

// Reporting hazards. The same pop-up form is used for new and edited hazards.
// After saving or deleting, the hazards and area counts are reloaded.
let hazardModal = null;

// Opens the form, filled in when editing or empty for a new hazard
function openHazardForm(hazard, latlng) {
    editingHazardId = hazard ? hazard.id : null;
    pendingLocation = latlng || null;

    document.getElementById('hazard-modal-title').textContent = hazard ? 'Edit hazard' : 'Report a hazard';
    document.getElementById('hazard-type').value = hazard ? hazard.properties.hazard_type : 'pothole';
    document.getElementById('hazard-description').value = hazard ? hazard.properties.description : '';
    document.getElementById('hazard-form-errors').classList.add('d-none');

    if (pendingLocation) {
        pendingMarker = L.marker(pendingLocation, { icon: hazardIcon('other'), opacity: 0.7 }).addTo(map);
    }
    map.closePopup();
    hazardModal.show();
}

// Saves the form: PATCH for an edit, or POST with the clicked location for a new hazard
async function saveHazard(event) {
    event.preventDefault();

    const properties = {
        hazard_type: document.getElementById('hazard-type').value,
        description: document.getElementById('hazard-description').value.trim()
    };
    const saveButton = document.getElementById('hazard-save');
    saveButton.disabled = true;

    try {
        if (editingHazardId) {
            await sendJson('PATCH', `/hazards/${editingHazardId}/`, { type: 'Feature', properties });
        } else {
            await sendJson('POST', '/hazards/', {
                type: 'Feature',
                geometry: { type: 'Point', coordinates: [pendingLocation.lng, pendingLocation.lat] },
                properties
            });
        }
        hazardModal.hide();
        await refreshHazards();
    } catch (error) {
        const errors = document.getElementById('hazard-form-errors');
        errors.textContent = error.message;
        errors.classList.remove('d-none');
    } finally {
        saveButton.disabled = false;
    }
}

// Asks for confirmation, then deletes the hazard
async function deleteHazard(id) {
    if (!confirm('Delete this hazard report?')) return;
    try {
        await sendJson('DELETE', `/hazards/${id}/`);
        map.closePopup();
        await refreshHazards();
    } catch (error) {
        alert(`Could not delete hazard: ${error.message}`);
    }
}

// Reloads the hazards and the area counts after a change, and the danger zones if shown
async function refreshHazards() {
    await Promise.all([loadHazards(getCurrentFilters().hazards), loadAreas()]);
    updateResultsSummary();
    if (map.hasLayer(layers.dangerZones)) loadDangerZones();
}

// When the page has loaded: set up the form, colour the filter dots, connect the buttons
// and load the map data
document.addEventListener('DOMContentLoaded', function() {
    hazardModal = new bootstrap.Modal(document.getElementById('hazard-modal'));
    document.getElementById('hazard-modal').addEventListener('hidden.bs.modal', () => {
        if (pendingMarker) {
            map.removeLayer(pendingMarker);
            pendingMarker = null;
        }
    });
    document.getElementById('hazard-form').addEventListener('submit', saveHazard);

    document.querySelectorAll('[data-hazard-swatch]').forEach(el => {
        el.style.background = HAZARD_COLORS[el.dataset.hazardSwatch] || HAZARD_COLORS.other;
    });

    // Each button and what clicking it does
    const clickHandlers = {
        'apply-filters': applyFilters,
        'clear-filters': clearFilters,
        'nearest-search-btn': () => toggleClickMode('nearest'),
        'radius-search-btn': () => toggleClickMode('radius'),
        'locate-btn': locateUser,
        'report-hazard': () => toggleClickMode('report'),
        'export-hazards': () => downloadJson({ type: 'FeatureCollection', features: current.hazards }, 'hazards_export.geojson'),
        'export-stations': () => downloadJson({ type: 'FeatureCollection', features: current.stations }, 'stations_export.geojson')
    };
    Object.entries(clickHandlers).forEach(([id, handler]) => {
        const element = document.getElementById(id);
        if (element) element.addEventListener('click', handler);
    });

    // Danger zones: the tick box switches the layer, and a new radius reloads it if shown
    document.getElementById('danger-zones-toggle').addEventListener('change', e => toggleDangerZones(e.target.checked));
    document.getElementById('danger-zone-buffer').addEventListener('change', () => {
        if (map.hasLayer(layers.dangerZones)) loadDangerZones();
    });

    // Esc cancels a map pick. Enter on the focused map picks its centre, so it works without a mouse.
    document.addEventListener('keydown', e => {
        if (e.key === 'Escape') setClickMode(null);
        if (e.key === 'Enter' && clickMode && e.target === map.getContainer()) {
            map.fire('click', { latlng: map.getCenter() });
        }
    });

    applyFilters();
});

