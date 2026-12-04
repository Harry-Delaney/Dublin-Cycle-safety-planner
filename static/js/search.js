// Proximity searches (Lab 5): "nearest bikes" and "hazards nearby" from a clicked point
// or from your location. PostGIS does the distance work; the map draws a ring and a
// dashed line to each result, and the side panel lists them.

import { fetchFeatures } from './api.js';
import { getCurrentFilters } from './filters.js';
import { hazardPopup } from './hazards.js';
import { map } from './layers.js';
import { clickMode } from './modes.js';
import { stationPopup } from './stations.js';
import { formatDistance } from './utils.js';

// Search results (circles, rings and lines) go on their own layer so they're easy to clear
const proximityLayer = L.featureGroup().addTo(map);

// Removes the last search from the map and the side panel
function clearProximityResults() {
    proximityLayer.clearLayers();
    document.getElementById('proximity-results').replaceChildren();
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

/**
 * Runs "nearest bikes" (5 nearest stations with bikes) or "hazards nearby" (within the
 * radius, using the ticked hazard types) from a point. The radius is checked first.
 * @param {L.LatLng} latlng The search point.
 * @param {string} mode 'nearest' or 'radius'.
 */
export async function runProximitySearch(latlng, mode) {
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

/**
 * "Use my location": the browser finds where you are, then the selected search runs
 * from there (hazards nearby if that mode is on, otherwise nearest bikes).
 */
export function locateUser() {
    document.getElementById('proximity-status').textContent = 'Finding your location…';
    map.locate({ enableHighAccuracy: true });
}

/** Connects the location result from locateUser() to the search. */
export function initSearch() {
    map.on('locationfound', e => {
        runProximitySearch(e.latlng, clickMode === 'radius' ? 'radius' : 'nearest');
    });

    map.on('locationerror', e => {
        document.getElementById('proximity-status').textContent =
            `Could not get your location (${e.message}). Choose a search and click the map instead.`;
    });
}
