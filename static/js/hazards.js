// Hazard reports: pins coloured by type, plus the form for reporting, editing and
// deleting them. After a change a "hazardschange" event is sent, so filters.js and
// danger-zones.js can reload what depends on the hazards (Lab 9 CustomEvent).

import { apiFetch, fetchFeatures } from './api.js';
import { config, current, layers, map } from './layers.js';
import { isNetworkError, queueReport, setQueueNote } from './offline-queue.js';
import { escapeHtml } from './utils.js';

/** Colour for each hazard type, used for the pins and the dots in the filters. */
export const HAZARD_COLORS = {
    pothole: '#e67e22',
    poor_visibility: '#8e44ad',
    dangerous_junction: '#e74c3c',
    obstruction: '#d4ac0d',
    other: '#7f8c8d'
};

// The form: a Bootstrap modal, the hazard being edited (or null for a new one),
// the clicked location for a new one, and a faded pin marking that spot
let hazardModal = null;
let editingHazardId = null;
let pendingLocation = null;
let pendingMarker = null;

/**
 * A coloured pin with a "!" for a hazard type.
 * @param {string} hazardType e.g. 'pothole'.
 * @returns {L.DivIcon}
 */
export function hazardIcon(hazardType) {
    const color = HAZARD_COLORS[hazardType] || HAZARD_COLORS.other;
    return L.divIcon({
        className: '',
        html: `<div class="hazard-icon" style="background:${color}"><span>!</span></div>`,
        iconSize: [24, 24],
        iconAnchor: [12, 24],
        popupAnchor: [0, -24]
    });
}

// Only the person who reported a hazard, or staff, see Edit and Delete.
// The API checks this again; hiding the buttons is just for the user (Lab 10 §5).
function canEditHazard(props) {
    return config.isAuthenticated && (config.isStaff || props.reported_by === config.username);
}

/**
 * Popup for a hazard: its details, plus Edit and Delete buttons when the user may change it.
 * Built as an element so the buttons can have click handlers.
 * @param {object} hazard A hazard GeoJSON feature.
 * @returns {HTMLElement}
 */
export function hazardPopup(hazard) {
    const props = hazard.properties;
    const el = document.createElement('div');
    el.innerHTML = `
        <h6>⚠️ ${escapeHtml(props.hazard_type_display)}</h6>
        ${props.description ? `<p class="mb-1">${escapeHtml(props.description)}</p>` : ''}
        <p class="mb-0 small text-muted">
            Reported ${new Date(props.created_at).toLocaleDateString()}
            ${props.reported_by ? `by ${escapeHtml(props.reported_by)}` : ''}
        </p>
    `;

    if (canEditHazard(props)) {
        const buttons = document.createElement('div');
        buttons.className = 'd-flex gap-2 mt-2';
        buttons.innerHTML = `
            <button type="button" class="btn btn-sm btn-outline-primary">Edit</button>
            <button type="button" class="btn btn-sm btn-outline-danger">Delete</button>
        `;
        const [editButton, deleteButton] = buttons.querySelectorAll('button');
        editButton.addEventListener('click', () => openHazardForm(hazard));
        deleteButton.addEventListener('click', () => deleteHazard(hazard.id));
        el.appendChild(buttons);
    }
    return el;
}

// Redraws the hazard pins; the title is read out by screen readers
function displayHazards(hazards) {
    layers.hazards.clearLayers();

    L.geoJSON(hazards, {
        pointToLayer: (feature, latlng) => L.marker(latlng, {
            icon: hazardIcon(feature.properties.hazard_type),
            title: `${feature.properties.hazard_type_display} hazard`
        }),
        onEachFeature: (feature, layer) => layer.bindPopup(() => hazardPopup(feature))
    }).addTo(layers.hazards);
}

/**
 * Loads the hazards, keeps them in current.hazards and draws them.
 * No types ticked means no hazards. The near-lanes filter has its own API endpoint.
 * @param {object} [filters] { hazard_type: [...], nearLanes: bool, distance: metres }.
 */
export async function loadHazards(filters = {}) {
    const { nearLanes, distance, ...params } = filters;

    if (params.hazard_type && params.hazard_type.length === 0) {
        current.hazards = [];
    } else if (nearLanes) {
        current.hazards = await fetchFeatures('/hazards/near_lanes/', { ...params, distance });
    } else {
        current.hazards = await fetchFeatures('/hazards/', params);
    }
    displayHazards(current.hazards);
}

/**
 * Opens the hazard form: filled in when editing, empty for a new hazard at latlng.
 * @param {?object} hazard The hazard feature to edit, or null for a new one.
 * @param {L.LatLng} [latlng] Where a new hazard is.
 */
export function openHazardForm(hazard, latlng) {
    editingHazardId = hazard ? hazard.id : null;
    pendingLocation = latlng || null;

    document.getElementById('hazard-modal-title').textContent = hazard ? 'Edit hazard' : 'Report a hazard';
    document.getElementById('hazard-type').value = hazard ? hazard.properties.hazard_type : 'pothole';
    document.getElementById('hazard-description').value = hazard ? hazard.properties.description : '';
    document.getElementById('hazard-form-errors').classList.add('d-none');

    if (pendingLocation) {
        pendingMarker = L.marker(pendingLocation, { icon: hazardIcon('other'), opacity: 0.7 }).addTo(map);
    }
    map.closePopup();
    hazardModal.show();
}

// Tells the other modules the hazards have changed
function announceChange() {
    document.dispatchEvent(new CustomEvent('hazardschange'));
}

// POSTs a new hazard. With no connection (offline, or fetch fails) it is queued in IndexedDB
// instead (offline-queue.js). A refusal from the API, such as invalid data, is thrown as usual.
// Returns true if the hazard was sent, false if it was queued.
async function createHazard(body) {
    if (navigator.onLine) {
        try {
            await apiFetch('/hazards/', { method: 'POST', body });
            return true;
        } catch (error) {
            if (!isNetworkError(error)) throw error;
        }
    }
    await queueReport(body);
    await setQueueNote("Saved offline. It will be sent when you're back online");
    return false;
}

// Saves the form: PATCH for an edit, or POST with the clicked location for a new hazard.
// The API's message is shown in the form if it refuses.
async function saveHazard(event) {
    event.preventDefault();

    const properties = {
        hazard_type: document.getElementById('hazard-type').value,
        description: document.getElementById('hazard-description').value.trim()
    };
    const saveButton = document.getElementById('hazard-save');
    saveButton.disabled = true;

    try {
        if (editingHazardId) {
            await apiFetch(`/hazards/${editingHazardId}/`, {
                method: 'PATCH',
                body: { type: 'Feature', properties }
            });
            hazardModal.hide();
            announceChange();
        } else {
            const sent = await createHazard({
                type: 'Feature',
                geometry: { type: 'Point', coordinates: [pendingLocation.lng, pendingLocation.lat] },
                properties
            });
            hazardModal.hide();
            if (sent) announceChange();
        }
    } catch (error) {
        const errors = document.getElementById('hazard-form-errors');
        errors.textContent = error.message;
        errors.classList.remove('d-none');
    } finally {
        saveButton.disabled = false;
    }
}

// Asks for confirmation, then deletes the hazard
async function deleteHazard(id) {
    if (!confirm('Delete this hazard report?')) return;
    try {
        await apiFetch(`/hazards/${id}/`, { method: 'DELETE' });
        map.closePopup();
        announceChange();
    } catch (error) {
        alert(`Could not delete hazard: ${error.message}`);
    }
}

/**
 * Sets up the hazard form: the modal, removing the faded pin when it closes, and saving.
 * Also colours the hazard type dots in the filters.
 */
export function initHazards() {
    const modal = document.getElementById('hazard-modal');
    hazardModal = new bootstrap.Modal(modal);
    modal.addEventListener('hidden.bs.modal', () => {
        if (pendingMarker) {
            map.removeLayer(pendingMarker);
            pendingMarker = null;
        }
    });
    document.getElementById('hazard-form').addEventListener('submit', saveHazard);

    document.querySelectorAll('[data-hazard-swatch]').forEach(el => {
        el.style.background = HAZARD_COLORS[el.dataset.hazardSwatch] || HAZARD_COLORS.other;
    });
}
