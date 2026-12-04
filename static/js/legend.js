// Legend (bottom right) explaining the area, station, lane and danger zone colours.
// The colours come from the modules that draw each layer, so the two can't drift apart.

import { AREA_GRADES, getAreaColor } from './areas.js';
import { DANGER_COLOR } from './danger-zones.js';
import { LANE_COLORS } from './lanes.js';
import { map } from './layers.js';
import { getStationColor } from './stations.js';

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

/** Adds the legend to the map. */
export function initLegend() {
    legend.addTo(map);
}
