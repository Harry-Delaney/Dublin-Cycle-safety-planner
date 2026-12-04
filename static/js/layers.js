// The map itself: background maps, panes, the data layers and the layer control.
// Every other module imports the map and layers from here.

/** Details of the logged-in user, passed in from the Django page with json_script. */
export const config = JSON.parse(document.getElementById('map-config').textContent);

// The map opens centred on Dublin city centre, at zoom level 13
const DUBLIN_CENTRE = [53.3498, -6.2603];

/** The Leaflet map. */
export const map = L.map('map').setView(DUBLIN_CENTRE, 13);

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
// Danger zones sit under the lanes; the at-risk lane highlights sit on top of them.
map.createPane('areasPane').style.zIndex = 350;
map.createPane('dangerZonesPane').style.zIndex = 370;
map.createPane('lanesPane').style.zIndex = 380;
map.createPane('atRiskLanesPane').style.zIndex = 390;

/** One layer group per data layer, each switched on or off from the layer control. */
export const layers = {
    areas: L.layerGroup().addTo(map),
    lanes: L.layerGroup().addTo(map),
    stations: L.layerGroup().addTo(map),
    hazards: L.layerGroup().addTo(map),
    dangerZones: L.layerGroup()  // Off until switched on
};

/** The features currently on the map, used for the counts and the exports. */
export const current = { stations: [], hazards: [], lanes: [], areas: [] };

// The layer control in the top right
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
