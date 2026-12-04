// Dublin Bikes stations: dots coloured by how many bikes are free

import { fetchFeatures } from './api.js';
import { current, layers } from './layers.js';
import { escapeHtml, formatDistance } from './utils.js';

/**
 * Station colour: red when empty, orange for 1-2 bikes, green for 3 or more.
 * @param {number} availableBikes
 * @returns {string} A CSS colour.
 */
export function getStationColor(availableBikes) {
    if (availableBikes === 0) return '#e74c3c';
    if (availableBikes < 3) return '#f39c12';
    return '#27ae60';
}

/**
 * Popup HTML for a station; shows the distance too when the API sent one.
 * @param {object} props The station's GeoJSON properties.
 * @returns {string}
 */
export function stationPopup(props) {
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

// Redraws the stations layer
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

/**
 * Loads the stations from the API, keeps them in current.stations and draws them.
 * @param {object} [filters] e.g. { has_bikes: 'true' }.
 */
export async function loadStations(filters = {}) {
    current.stations = await fetchFeatures('/stations/', filters);
    displayStations(current.stations);
}
