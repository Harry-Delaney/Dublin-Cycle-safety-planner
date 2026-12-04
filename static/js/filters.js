// The side panel filters: read them, reload every layer with them, and keep the counts
// in the strip above the map up to date.

import { loadAreas } from './areas.js';
import { loadHazards } from './hazards.js';
import { loadLanes } from './lanes.js';
import { current } from './layers.js';
import { loadStations } from './stations.js';

// Shows or hides the "Loading data..." box over the map
function showLoading(show) {
    document.getElementById('loading').style.display = show ? 'block' : 'none';
}

// Updates the counts in the strip above the map
function updateResultsSummary() {
    const bikes = current.stations.reduce((sum, s) => sum + (s.properties.available_bikes || 0), 0);
    document.getElementById('stations-count').textContent = current.stations.length;
    document.getElementById('bikes-count').textContent = bikes.toLocaleString();
    document.getElementById('hazards-count').textContent = current.hazards.length;
    document.getElementById('lanes-count').textContent = current.lanes.length;
}

/**
 * Reads the filter options from the side panel.
 * @returns {{stations: object, hazards: object, lanes: object}} Filters for each layer.
 */
export function getCurrentFilters() {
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

/**
 * Reloads every layer with the current filters, all at the same time (Promise.all).
 */
export async function applyFilters() {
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

/**
 * Resets the filters to their defaults and reloads the map.
 */
export function clearFilters() {
    document.querySelectorAll('.hazard-type-filter').forEach(el => { el.checked = true; });
    document.getElementById('hazards-near-lanes').checked = false;
    document.getElementById('near-lanes-distance').value = 50;
    document.getElementById('lane-type-filter').value = '';
    document.getElementById('stations-has-bikes').checked = false;
    applyFilters();
}

// After a hazard is saved or deleted, reload the hazards and the area counts
async function refreshHazards() {
    try {
        await Promise.all([loadHazards(getCurrentFilters().hazards), loadAreas()]);
        updateResultsSummary();
    } catch (error) {
        console.error('Error reloading hazards:', error);
    }
}

/** Reloads the hazards whenever hazards.js reports a change. */
export function initFilters() {
    document.addEventListener('hazardschange', refreshHazards);
}
