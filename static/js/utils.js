// Small helpers shared by the map modules

/**
 * Makes user text safe to put inside popup HTML (Lab 7 §5.1).
 * @param {*} value Text from the API; null or undefined gives ''.
 * @returns {string} The text with <, >, & and quotes escaped.
 */
export function escapeHtml(value) {
    const div = document.createElement('div');
    div.textContent = value ?? '';
    return div.innerHTML;
}

/**
 * Formats a distance, e.g. 850 becomes "850 m" and 1500 becomes "1.5 km".
 * @param {number} metres
 * @returns {string}
 */
export function formatDistance(metres) {
    return metres < 1000 ? `${Math.round(metres)} m` : `${(metres / 1000).toFixed(1)} km`;
}

/**
 * Saves data as a file by making a temporary download link and clicking it (Lab 6 §3.5).
 * @param {object} data Anything JSON can hold, e.g. a FeatureCollection.
 * @param {string} filename Name of the downloaded file.
 */
export function downloadJson(data, filename) {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}
