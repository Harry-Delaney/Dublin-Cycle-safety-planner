// Offline queue for new hazard reports. A report that can't be sent because there's no
// connection is kept in IndexedDB and sent when the connection returns. The queue holds
// only the request body: the CSRF token and login are read when it is sent, by apiFetch,
// so nothing sensitive is stored.

import { apiFetch } from './api.js';
import { config } from './layers.js';

const DB_NAME = 'cyclesafe';
const STORE = 'pending_reports';
const SYNC_TAG = 'sync-hazards';

let syncing = false;   // True while syncQueue() runs, so two runs never overlap
let note = '';         // Last message for the user, shown in the banner
let noteTimer = null;

/**
 * True when fetch failed because the server couldn't be reached. apiFetch passes fetch's
 * TypeError on unchanged, while an error the API sent back has a status.
 * @param {Error} error
 * @returns {boolean}
 */
export function isNetworkError(error) {
    return error instanceof TypeError;
}

// Opens the database; the store's keys count up (1, 2, 3...), so key order is the order queued
function openDb() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(STORE, { autoIncrement: true });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

// Runs one request on the store and resolves with its result once the transaction is saved
async function run(mode, action) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(STORE, mode);
        const request = action(transaction.objectStore(STORE));
        transaction.oncomplete = () => { db.close(); resolve(request.result); };
        transaction.onerror = transaction.onabort = () => { db.close(); reject(transaction.error); };
    });
}

/**
 * Saves a report to send later, and asks the browser for a background sync.
 * @param {object} payload The hazard GeoJSON feature, as it would be POSTed.
 * @returns {Promise<number>} The queue id.
 */
export async function queueReport(payload) {
    const id = await run('readwrite', store => store.add(payload));
    await renderBanner();
    requestBackgroundSync();
    return id;
}

/**
 * The queued reports, oldest first.
 * @returns {Promise<{id: number, payload: object}[]>}
 */
export async function getPending() {
    let keys;
    const payloads = await run('readonly', store => {
        keys = store.getAllKeys();
        return store.getAll();
    });
    return payloads.map((payload, index) => ({ id: keys.result[index], payload }));
}

/** Removes one report from the queue. @param {number} id The queue id. */
export async function removePending(id) {
    await run('readwrite', store => store.delete(id));
}

/** @returns {Promise<number>} How many reports are waiting. */
export function pendingCount() {
    return run('readonly', store => store.count());
}

// Background Sync needs a service worker and a browser that has it (Chromium); elsewhere
// the "online" event and the load check in initOfflineQueue() do the job
function requestBackgroundSync() {
    if (!('serviceWorker' in navigator)) return;
    navigator.serviceWorker.ready
        .then(registration => registration.sync && registration.sync.register(SYNC_TAG))
        .catch(() => {});
}

/**
 * Shows a message in the banner next to the waiting count.
 * @param {string} text The message ('' clears it).
 * @param {number} [clearAfter] Milliseconds until it is cleared; stays until replaced if left out.
 */
export function setQueueNote(text, clearAfter) {
    note = text;
    clearTimeout(noteTimer);
    if (clearAfter) noteTimer = setTimeout(() => setQueueNote(''), clearAfter);
    return renderBanner();
}

// "Message · N reports waiting to sync", hidden when there is nothing to show
async function renderBanner() {
    const banner = document.getElementById('queue-banner');
    if (!banner) return;
    const count = await pendingCount().catch(() => 0);
    const parts = [];
    if (note) parts.push(note);
    if (count) parts.push(`${count} report${count === 1 ? '' : 's'} waiting to sync`);
    banner.textContent = parts.join(' · ');
    banner.classList.toggle('d-none', parts.length === 0);
}

// 4xx means the API refused this report for good, except these two, which are worth retrying
function isRejection(error) {
    return error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status);
}

// Sends the queue in order. Returns why it stopped early ('network', 'auth', 'server'), if it did.
async function sendAll(result) {
    for (const { id, payload } of await getPending()) {
        try {
            await apiFetch('/hazards/', { method: 'POST', body: payload });
            await removePending(id);
            result.sent += 1;
        } catch (error) {
            if (isNetworkError(error)) return 'network';
            // Logged out (or the session's CSRF token expired): keep the report
            if (error.status === 401 || error.status === 403) return 'auth';
            if (!isRejection(error)) return 'server';
            await removePending(id);
            result.rejected.push(error.message);
        }
    }
    return null;
}

/**
 * Sends the queued reports one by one, oldest first. A sent report is removed. A network
 * or server failure stops the run and keeps the rest; a report the API rejects (4xx) is
 * dropped and the user told. Does nothing if a run is already going.
 * @returns {Promise<{sent: number, rejected: string[], stopped: ?string}>}
 */
export async function syncQueue() {
    const result = { sent: 0, rejected: [], stopped: null };
    if (syncing || !navigator.onLine || !(await pendingCount())) return result;

    syncing = true;
    try {
        if (!config.isAuthenticated) {
            result.stopped = 'auth';
        } else {
            result.stopped = await sendAll(result);
        }
    } finally {
        syncing = false;
    }

    await reportResult(result);
    // Hazards just added by the queue: filters.js and danger-zones.js reload on this event
    if (result.sent) document.dispatchEvent(new CustomEvent('hazardschange'));
    return result;
}

// Tells the user how the run went
function reportResult({ sent, rejected, stopped }) {
    if (stopped === 'auth') return setQueueNote('Log in to send your saved reports.');
    if (rejected.length) {
        return setQueueNote(`${rejected.length} saved report${rejected.length === 1 ? ' was' : 's were'} rejected: ${rejected[0]}`);
    }
    if (sent && !stopped) return setQueueNote(`Sent ${sent} saved report${sent === 1 ? '' : 's'}.`, 5000);
    return renderBanner();
}

/**
 * Starts the sync triggers: the banner, the "online" event, a message from the service
 * worker's background sync, and one try now in case reports were left from last time.
 */
export function initOfflineQueue() {
    window.addEventListener('online', syncQueue);

    if ('serviceWorker' in navigator) {
        navigator.serviceWorker.addEventListener('message', event => {
            if (event.data && event.data.type === SYNC_TAG) syncQueue();
        });
    }

    renderBanner();
    if (navigator.onLine) syncQueue();
}
