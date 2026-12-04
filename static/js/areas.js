// Hazards per area: each area is coloured by how many hazards it contains. Hovering
// highlights an area and shows its count in the info box (top right); clicking zooms in.

import { fetchFeatures } from './api.js';
import { current, layers, map } from './layers.js';
import { clickMode } from './modes.js';
import { escapeHtml } from './utils.js';

/** Hazard counts where the area colour changes (also used to build the legend). */
export const AREA_GRADES = [0, 1, 5, 10, 20];

/**
 * Area fill colour for a hazard count, light yellow to dark red (Lab 6 getRegionColor).
 * @param {number} hazardCount
 * @returns {string} A CSS colour.
 */
export function getAreaColor(hazardCount) {
    return hazardCount >= 20 ? '#bd0026' :
           hazardCount >= 10 ? '#f03b20' :
           hazardCount >= 5  ? '#fd8d3c' :
           hazardCount >= 1  ? '#fecc5c' :
                               '#ffffb2';
}

let areasGeoJson = null;

// Remembers the outlined area, so a missed mouseout on a fast move can't leave an outline behind
let highlightedArea = null;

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
                mouseout: clearHighlight,
                click: zoomToFeature
            });
        }
    }).addTo(layers.areas);
}

/**
 * Loads the areas with their hazard counts, keeps them in current.areas and draws them.
 */
export async function loadAreas() {
    current.areas = await fetchFeatures('/areas/hazard_counts/');
    displayAreas(current.areas);
}

/**
 * Adds the info box. It is only shown while the areas layer is switched on, and the
 * outline is cleared when the mouse leaves the map.
 */
export function initAreas() {
    info.addTo(map);
    map.on('mouseout', clearHighlight);
    map.on('overlayadd', e => { if (e.layer === layers.areas) info.addTo(map); });
    map.on('overlayremove', e => { if (e.layer === layers.areas) info.remove(); });
}
