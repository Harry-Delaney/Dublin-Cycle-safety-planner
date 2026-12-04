// Cycle lanes: lines coloured by lane type

import { fetchFeatures } from './api.js';
import { current, layers } from './layers.js';
import { escapeHtml } from './utils.js';

/** Colour for each type of cycle lane, also used by the legend. */
export const LANE_COLORS = {
    segregated: '#1e8449',
    painted: '#2e86c1',
    shared: '#7d3c98',
    greenway: '#17a589',
    other: '#95a5a6'
};

// Redraws the lanes, in their own pane so they sit above the areas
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

/**
 * Loads the lanes from the API, keeps them in current.lanes and draws them.
 * @param {object} [filters] e.g. { lane_type: 'segregated' }.
 */
export async function loadLanes(filters = {}) {
    current.lanes = await fetchFeatures('/lanes/', filters);
    displayLanes(current.lanes);
}
