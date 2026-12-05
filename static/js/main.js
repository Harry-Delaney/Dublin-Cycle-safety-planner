// Entry point for the map page, loaded with <script type="module">. Module scripts run
// once the page has been read, so the DOM is ready here without waiting for DOMContentLoaded.
// Each module sets itself up in turn, then the buttons are connected and the data loaded.

import { initAreas } from './areas.js';
import { initDangerZones } from './danger-zones.js';
import { applyFilters, clearFilters, initFilters } from './filters.js';
import { initHazards, openHazardForm } from './hazards.js';
import { current, map } from './layers.js';
import { initOfflineQueue } from './offline-queue.js';
import { initLegend } from './legend.js';
import { clickMode, setClickMode, toggleClickMode } from './modes.js';
import { RideMode } from './alerts.js';
import { SafeRoutes } from './routes.js';
import { initSearch, locateUser, runProximitySearch } from './search.js';
import { downloadJson } from './utils.js';

// Controls on the map: the info box goes under the layer control, then the legend
initAreas();
initLegend();
initDangerZones();
initSearch();
initFilters();
initHazards();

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

// Esc cancels a map pick. Enter on the focused map picks its centre, so it works without a mouse.
document.addEventListener('keydown', e => {
    if (e.key === 'Escape') setClickMode(null);
    if (e.key === 'Enter' && clickMode && e.target === map.getContainer()) {
        map.fire('click', { latlng: map.getCenter() });
    }
});

SafeRoutes.init();
RideMode.init();

applyFilters();
initOfflineQueue();
