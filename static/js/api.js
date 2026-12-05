// Talking to the Cycle Safe API. Every request goes through apiFetch(), so the base URL,
// the CSRF header and the error handling live in one place.

// All API URLs start here, so a new API version is a one-line change
const API_BASE = '/api/v1';

// Reads a cookie by name (Django's CSRF token is in "csrftoken")
function getCookie(name) {
    const cookie = document.cookie.split(';')
        .map(item => item.trim())
        .find(item => item.startsWith(`${name}=`));
    return cookie ? decodeURIComponent(cookie.substring(name.length + 1)) : null;
}

// Turns an API error body into a message for the user. Every error has the shape
// {"error": {"code", "message", "details"}}; for invalid data, details lists the fields,
// e.g. "hazard_type: "lava" is not a valid choice."
function apiErrorMessage(data, status) {
    const error = data && data.error;
    if (!error || !error.message) return `Request failed (${status})`;
    const details = error.details;
    if (error.code === 'invalid' && details && typeof details === 'object') {
        return Object.entries(details)
            .map(([field, problems]) => `${field}: ${[].concat(problems).join(' ')}`)
            .join('\n');
    }
    return error.message;
}

// Builds "?a=1&b=2" from an object. Arrays repeat the key (?hazard_type=a&hazard_type=b)
// and empty values are left out.
function queryString(params) {
    const search = new URLSearchParams();
    Object.entries(params).forEach(([key, value]) => {
        if (Array.isArray(value)) {
            value.forEach(item => search.append(key, item));
        } else if (value !== '' && value !== null && value !== undefined) {
            search.append(key, value);
        }
    });
    const text = search.toString();
    return text ? `?${text}` : '';
}

/**
 * Sends a request to the API and returns the JSON reply.
 * Anything other than GET carries the CSRF token from the cookie (Lab 10 §3).
 * If the server can't be reached at all, fetch's TypeError is passed on unchanged,
 * so callers can tell "offline" apart from an error the API sent back.
 *
 * @param {string} path API path after /api/v1, e.g. '/hazards/'.
 * @param {object} [options]
 * @param {string} [options.method='GET'] HTTP method.
 * @param {object} [options.params] Query string values; arrays repeat the key.
 * @param {object} [options.body] Sent as JSON.
 * @param {AbortSignal} [options.signal] Cancels the request (AbortController).
 * @param {RequestCache} [options.cache] e.g. 'no-store' to skip the service worker's data cache.
 * @returns {Promise<object|null>} The parsed reply, or null for 204 No Content.
 * @throws {Error} With the API's message and the HTTP status as error.status when the response is not ok.
 */
export async function apiFetch(path, { method = 'GET', params = {}, body, signal, cache } = {}) {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (method !== 'GET') headers['X-CSRFToken'] = getCookie('csrftoken');

    const response = await fetch(`${API_BASE}${path}${queryString(params)}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal,
        cache
    });
    if (response.status === 204) return null;

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
        const error = new Error(apiErrorMessage(data, response.status));
        error.status = response.status;  // Lets callers tell a refused request from a lost connection
        throw error;
    }
    return data;
}

/**
 * Loads a GeoJSON layer and returns its features. Each filter becomes a URL option,
 * e.g. { hazard_type: 'pothole' } gives ?hazard_type=pothole.
 *
 * @param {string} path API path, e.g. '/stations/'.
 * @param {object} [filters] Query string values.
 * @param {AbortSignal} [signal] Cancels the request.
 * @returns {Promise<object[]>} The GeoJSON features (empty if none).
 */
export async function fetchFeatures(path, filters = {}, signal = undefined) {
    const data = await apiFetch(path, { params: filters, signal });
    return data.features || [];
}
