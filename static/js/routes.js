// Safe route planner: pick a start and end on the map (or start from your location),
// get bike routes scored for safety by POST /api/routes/score/, compare them in the side
// panel, and save the ones you like (logged-in users) to /api/saved-routes/.
//
// Loaded after map.js and uses its shared map, helpers (formatDistance, fetchFeatures,
// sendJson, getCookie) and click modes (setClickMode, "route" mode).
(function (global) {
    'use strict';

    // Score bands: green 70+, amber 40-69, red under 40 (same bands as the panel key)
    const SCORE_BANDS = [
        { min: 70, color: '#1e8449', label: 'Safe' },
        { min: 40, color: '#f39c12', label: 'Mixed', text: '#212529' },  // Dark text for contrast
        { min: 0, color: '#c0392b', label: 'Risky' }
    ];

    function scoreBand(score) {
        return SCORE_BANDS.find(band => score >= band.min) || SCORE_BANDS[SCORE_BANDS.length - 1];
    }

    // e.g. 1100 seconds becomes "18 min", 3900 becomes "1 h 5 min"
    function formatDuration(seconds) {
        const minutes = Math.max(1, Math.round(seconds / 60));
        return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
    }

    // A small coloured badge with the score, for the table and the saved list
    function scoreBadge(score) {
        const badge = document.createElement('span');
        badge.className = 'score-badge';
        badge.style.background = scoreBand(score).color;
        badge.style.color = scoreBand(score).text || 'white';
        badge.textContent = Math.round(score);
        badge.title = `${scoreBand(score).label} (${score} out of 100)`;
        return badge;
    }

    const SafeRoutes = {
        stage: null,        // null, 'start' or 'end': which point the next map click sets
        start: null,        // L.LatLng of the start point
        routes: [],         // Scored route features from the API, safest first
        lines: [],          // The Leaflet layer drawn for each route, same order as routes
        selected: 0,        // Index of the highlighted route
        request: null,      // AbortController for the scoring request in progress

        init() {
            this.panel = document.getElementById('route-results');
            if (!this.panel) return;
            this.status = document.getElementById('route-status');
            this.hint = document.getElementById('map-hint');
            this.saveForm = document.getElementById('route-save-form');
            this.savedList = document.getElementById('saved-routes-list');

            // Routes sit above the lanes and areas but under the markers
            map.createPane('routesPane').style.zIndex = 450;
            this.layer = L.featureGroup().addTo(map);

            document.getElementById('route-mode-btn').addEventListener('click', () => this.toggle());
            document.getElementById('route-locate-btn').addEventListener('click', () => this.startFromLocation());
            document.getElementById('route-clear-btn').addEventListener('click', () => this.clear());
            if (this.saveForm) this.saveForm.addEventListener('submit', e => this.saveSelected(e));

            // Map clicks only count while in route mode; map.js ignores them in this mode.
            // Enter on the focused map also arrives here as a click at the map's centre.
            map.on('click', e => {
                if (clickMode === 'route' && this.stage) this.pickPoint(e.latlng);
            });

            // Another mode was chosen, or Esc was pressed: stop picking but keep any routes
            document.addEventListener('clickmodechange', e => {
                if (e.detail.mode !== 'route' && this.stage) {
                    this.stage = null;
                    if (!this.routes.length) this.clearMarkers();
                    this.setStatus('Route planning cancelled.');
                }
            });

            if (this.savedList) this.loadSaved();
        },

        setStatus(message, isError = false) {
            this.status.textContent = message;
            this.status.classList.toggle('text-danger', isError);
            this.status.classList.toggle('text-muted', !isError);
        },

        showHint(message) {
            this.hint.textContent = message;
            this.hint.style.display = 'block';
        },

        // The button turns route mode on (pick start, then end) or off again
        toggle() {
            if (clickMode === 'route') {
                setClickMode(null);
                return;
            }
            this.clear();
            setClickMode('route');
            this.stage = 'start';
            this.showHint('Click the start of your trip, or press Enter on the map to use its centre (Esc to cancel)');
            this.setStatus('Choose a start point on the map.');
        },

        // Start from the browser's location, then wait for a click on the destination.
        // Uses the Geolocation API directly so map.js's "Use my location" search isn't triggered.
        startFromLocation() {
            if (!('geolocation' in navigator)) {
                this.setStatus('Your browser can\'t share your location. Click the map instead.', true);
                return;
            }
            this.setStatus('Finding your location…');
            navigator.geolocation.getCurrentPosition(
                position => {
                    this.clear();
                    setClickMode('route');
                    this.stage = 'start';
                    this.pickPoint(L.latLng(position.coords.latitude, position.coords.longitude));
                    map.panTo(this.start);
                },
                error => this.setStatus(`Could not get your location (${error.message}). Click the map instead.`, true),
                { enableHighAccuracy: true, timeout: 10000 }
            );
        },

        // First click sets the start (green dot), the second sets the end and gets the routes
        pickPoint(latlng) {
            map.closePopup();
            if (this.stage === 'start') {
                this.start = latlng;
                this.marker(latlng, '#1e8449', 'Start');
                this.stage = 'end';
                this.showHint('Now click your destination (Esc to cancel)');
                this.setStatus('Start set. Choose a destination on the map.');
            } else if (this.stage === 'end') {
                this.stage = null;
                this.marker(latlng, '#0b2545', 'Destination');
                setClickMode(null);
                this.fetchRoutes(this.start, latlng);
            }
        },

        marker(latlng, color, label) {
            L.circleMarker(latlng, { radius: 8, color: '#fff', weight: 3, fillColor: color, fillOpacity: 1, pane: 'markerPane' })
                .bindTooltip(label)
                .addTo(this.layer);
        },

        // Asks the server to route and score. Offline, router down (503), rate limit (429)
        // and bad points (400) all show the server's message in the panel.
        async fetchRoutes(start, end) {
            if (!navigator.onLine) {
                this.setStatus('You\'re offline. Route planning needs a connection.', true);
                return;
            }
            if (this.request) this.request.abort();
            this.request = new AbortController();

            this.setLoading(true);
            this.setStatus('Finding and scoring routes…');
            try {
                const response = await fetch('/api/routes/score/', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'X-CSRFToken': getCookie('csrftoken') },
                    body: JSON.stringify({ from: [start.lng, start.lat], to: [end.lng, end.lat] }),
                    signal: this.request.signal
                });
                const data = await response.json().catch(() => ({}));
                if (!response.ok) {
                    throw new Error(data.error || data.detail || `Request failed (${response.status})`);
                }
                this.showRoutes(data.features || []);
            } catch (error) {
                if (error.name === 'AbortError') return;
                // fetch itself fails (TypeError) when the server can't be reached at all
                const message = error instanceof TypeError
                    ? 'Could not reach the server. Check your connection and try again.'
                    : error.message;
                this.setStatus(`No route: ${message}`, true);
            } finally {
                this.setLoading(false);
            }
        },

        setLoading(loading) {
            document.getElementById('route-spinner').classList.toggle('d-none', !loading);
            document.getElementById('route-mode-btn').disabled = loading;
            document.getElementById('route-locate-btn').disabled = loading;
        },

        // Draws each route coloured by its score, the best (first) one thicker,
        // and builds the comparison table
        showRoutes(features) {
            this.removeRoutes();
            if (!features.length) {
                this.setStatus('No routes found between those points.', true);
                return;
            }
            this.routes = features;

            // Drawn last-to-first so the best route ends up on top
            this.lines = features.map(feature => L.geoJSON(feature, {
                pane: 'routesPane',
                style: { color: scoreBand(feature.properties.score).color, lineCap: 'round' }
            }));
            this.lines.slice().reverse().forEach(line => line.addTo(this.layer));
            this.lines.forEach((line, i) => line.on('click', () => {
                if (clickMode !== 'route') this.select(i);
            }));

            this.buildTable();
            this.select(0);
            map.fitBounds(this.layer.getBounds(), { padding: [30, 30] });
            this.setStatus(`${features.length} route${features.length === 1 ? '' : 's'} found, safest first.`);
            if (this.saveForm) {
                document.getElementById('route-name').value = `Safe route ${new Date().toLocaleDateString()}`;
                this.saveForm.classList.remove('d-none');
            }
        },

        // The comparison table: one row per route. The first cell is a button, so each
        // row can be chosen with Tab and Enter; clicking anywhere on the row works too.
        buildTable() {
            const table = document.createElement('table');
            table.className = 'table table-sm table-hover route-table mb-2';
            table.innerHTML = `
                <caption class="visually-hidden">Routes compared, safest first</caption>
                <thead><tr>
                    <th scope="col">Route</th><th scope="col">Score</th><th scope="col">Hazards</th>
                    <th scope="col">On lanes</th><th scope="col">Distance</th><th scope="col">Time</th>
                </tr></thead>`;
            const body = document.createElement('tbody');

            this.routes.forEach((route, i) => {
                const props = route.properties;
                const row = document.createElement('tr');
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'btn btn-link btn-sm p-0';
                button.textContent = i === 0 ? `${props.rank} (best)` : `${props.rank}`;
                button.addEventListener('click', e => { e.stopPropagation(); this.select(i); });

                const cells = [
                    button,
                    scoreBadge(props.score),
                    String(props.hazard_count),
                    `${Math.round(props.lane_share * 100)}%`,
                    formatDistance(props.distance_m),
                    formatDuration(props.duration_s)
                ];
                cells.forEach(content => {
                    const cell = document.createElement('td');
                    cell.append(content);
                    row.append(cell);
                });
                row.addEventListener('click', () => this.select(i));
                body.append(row);
            });

            table.append(body);
            this.panel.replaceChildren(table);
        },

        // Highlights one route: thicker and on top, the others faded.
        // The best route is always drawn a bit thicker than the alternatives.
        select(index) {
            this.selected = index;
            this.lines.forEach((line, i) => {
                const base = i === 0 ? 8 : 5;
                line.setStyle(i === index
                    ? { weight: base + 3, opacity: 1 }
                    : { weight: base, opacity: 0.45 });
            });
            this.lines[index].bringToFront();

            this.panel.querySelectorAll('tbody tr').forEach((row, i) => {
                row.classList.toggle('table-active', i === index);
                row.querySelector('button').setAttribute('aria-pressed', i === index);
            });
        },

        removeRoutes() {
            this.lines.forEach(line => this.layer.removeLayer(line));
            this.routes = [];
            this.lines = [];
            this.panel.replaceChildren();
            if (this.saveForm) this.saveForm.classList.add('d-none');
        },

        clearMarkers() {
            this.layer.clearLayers();
            this.lines = [];
        },

        // The Clear button: cancel any request, leave route mode and remove everything
        clear() {
            if (this.request) this.request.abort();
            this.stage = null;
            if (clickMode === 'route') setClickMode(null);
            this.removeRoutes();
            this.clearMarkers();
            this.start = null;
            this.setStatus('Plan a route, then compare how safe each option is.');
        },

        // Saves the highlighted route (the one picked in the table). The server works out its score and length again,
        // so only the line and a name are sent.
        async saveSelected(event) {
            event.preventDefault();
            const route = this.routes[this.selected];
            if (!route) return;
            const name = document.getElementById('route-name').value.trim() || 'My route';
            const button = document.getElementById('route-save-btn');
            button.disabled = true;
            try {
                await sendJson('POST', '/api/saved-routes/', {
                    type: 'Feature',
                    geometry: route.geometry,
                    properties: { name }
                });
                this.setStatus(`Saved "${name}".`);
                await this.loadSaved();
            } catch (error) {
                this.setStatus(`Could not save the route: ${error.message}`, true);
            } finally {
                button.disabled = false;
            }
        },

        // "My routes": each saved route has a Show button (name, score, length) and a Delete button
        async loadSaved() {
            try {
                const saved = await fetchFeatures('/api/saved-routes/');
                if (!saved.length) {
                    const empty = document.createElement('p');
                    empty.className = 'small text-muted mb-0';
                    empty.textContent = 'No saved routes yet.';
                    this.savedList.replaceChildren(empty);
                    return;
                }
                this.savedList.replaceChildren(...saved.map(route => this.savedItem(route)));
            } catch (error) {
                const message = document.createElement('p');
                message.className = 'small text-danger mb-0';
                message.textContent = `Could not load your routes: ${error.message}`;
                this.savedList.replaceChildren(message);
            }
        },

        savedItem(route) {
            const props = route.properties;
            const item = document.createElement('div');
            item.className = 'list-group-item d-flex align-items-center gap-2 p-1';

            const show = document.createElement('button');
            show.type = 'button';
            show.className = 'btn btn-link btn-sm text-start flex-grow-1 p-0';
            show.append(scoreBadge(props.safety_score ?? 0), ` ${props.name} · ${formatDistance(props.distance_m || 0)}`);
            show.setAttribute('aria-label', `Show ${props.name} on the map`);
            show.addEventListener('click', () => this.showSaved(route));

            const remove = document.createElement('button');
            remove.type = 'button';
            remove.className = 'btn btn-outline-danger btn-sm py-0';
            remove.textContent = 'Delete';
            remove.setAttribute('aria-label', `Delete ${props.name}`);
            remove.addEventListener('click', () => this.deleteSaved(route));

            item.append(show, remove);
            return item;
        },

        // Shows a saved route on its own, coloured by the score it had when saved
        showSaved(route) {
            this.clear();
            const props = route.properties;
            L.geoJSON(route, {
                pane: 'routesPane',
                style: { color: scoreBand(props.safety_score ?? 0).color, weight: 8, lineCap: 'round' }
            }).bindTooltip(props.name).addTo(this.layer);
            map.fitBounds(this.layer.getBounds(), { padding: [30, 30] });
            this.setStatus(`Showing "${props.name}": score ${props.safety_score}, ${formatDistance(props.distance_m || 0)}.`);
        },

        async deleteSaved(route) {
            if (!confirm(`Delete "${route.properties.name}"?`)) return;
            try {
                await sendJson('DELETE', `/api/saved-routes/${route.id}/`);
                this.setStatus(`Deleted "${route.properties.name}".`);
                await this.loadSaved();
            } catch (error) {
                this.setStatus(`Could not delete the route: ${error.message}`, true);
            }
        }
    };

    global.SafeRoutes = SafeRoutes;
    document.addEventListener('DOMContentLoaded', () => SafeRoutes.init());
})(window);
