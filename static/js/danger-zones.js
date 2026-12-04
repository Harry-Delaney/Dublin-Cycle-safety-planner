// Danger zones: a red circle around each hazard, plus a red outline on every lane that
// passes through one. Both come from the API for the chosen radius (10, 25 or 50 m),
// where PostGIS buffers the hazards and finds the lanes that cross them.

import { fetchFeatures } from './api.js';
import { layers, map } from './layers.js';
import { escapeHtml } from './utils.js';

/** Colour for the zones and the at-risk lanes, also used by the legend. */
export const DANGER_COLOR = '#c0392b';

// The request in progress, so a newer one can cancel it (Lab 9 AbortController)
let dangerZonesRequest = null;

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

// Loads the zones and at-risk lanes together for the chosen radius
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

// Reloads the zones only while they are on the map
function reloadIfShown() {
    if (map.hasLayer(layers.dangerZones)) loadDangerZones();
}

/**
 * Connects the danger zone controls. The side panel tick box adds or removes the layer;
 * the layer control does the same. Either way, overlayadd/overlayremove keep the tick
 * box in step and load the data. A new radius, or a changed hazard, reloads it if shown.
 */
export function initDangerZones() {
    const toggle = document.getElementById('danger-zones-toggle');

    map.on('overlayadd', e => {
        if (e.layer !== layers.dangerZones) return;
        toggle.checked = true;
        loadDangerZones();
    });

    map.on('overlayremove', e => {
        if (e.layer !== layers.dangerZones) return;
        toggle.checked = false;
        document.getElementById('danger-zones-status').textContent = 'Danger zones hidden.';
    });

    toggle.addEventListener('change', e => {
        const shown = map.hasLayer(layers.dangerZones);
        if (e.target.checked && !shown) map.addLayer(layers.dangerZones);
        if (!e.target.checked && shown) map.removeLayer(layers.dangerZones);
    });
    document.getElementById('danger-zone-buffer').addEventListener('change', reloadIfShown);
    document.addEventListener('hazardschange', reloadIfShown);
}
