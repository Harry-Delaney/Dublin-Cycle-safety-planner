// What a click on the map does: nothing (null), nearest bikes ('nearest'), hazards nearby
// ('radius'), report a hazard ('report') or plan a route ('route').
// A banner at the top of the map shows the current mode, and Esc cancels it.

import { map } from './layers.js';

/** The current click mode. Imports see each change (an ES module live binding). */
export let clickMode = null;

// The side panel button for each mode, highlighted while its mode is on
const MODE_BUTTONS = { nearest: 'nearest-search-btn', radius: 'radius-search-btn', route: 'route-mode-btn' };

// Banner text for each mode. Route mode writes its own (see routes.js).
const MODE_HINTS = {
    nearest: 'Click the map to find the nearest bikes, or press Enter on the map to use its centre (Esc to stop)',
    radius: 'Click the map to find hazards nearby, or press Enter on the map to use its centre (Esc to stop)',
    report: 'Click the map where the hazard is, or press Enter on the map to use its centre (Esc to cancel)'
};

/**
 * Switches the click mode, updates the buttons, cursor and banner, and announces the
 * change with a "clickmodechange" event so routes.js can keep in step (Lab 9).
 * @param {?string} mode 'nearest', 'radius', 'report', 'route', or null for none.
 */
export function setClickMode(mode) {
    clickMode = mode;
    document.getElementById('radius-control').classList.toggle('d-none', mode !== 'radius');
    Object.entries(MODE_BUTTONS).forEach(([name, id]) => {
        const button = document.getElementById(id);
        if (!button) return;
        button.classList.toggle('active', mode === name);
        button.setAttribute('aria-pressed', mode === name);
    });
    map.getContainer().classList.toggle('picking', mode !== null);

    const hint = document.getElementById('map-hint');
    hint.textContent = MODE_HINTS[mode] || '';
    hint.style.display = mode ? 'block' : 'none';
    document.dispatchEvent(new CustomEvent('clickmodechange', { detail: { mode } }));
}

/**
 * Turns a mode on, or off if it is already on (clicking the same button again).
 * @param {string} mode
 */
export function toggleClickMode(mode) {
    setClickMode(clickMode === mode ? null : mode);
}
