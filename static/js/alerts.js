// Ride mode: live hazard alerts while cycling. The browser tracks your position with
// watchPosition, the map follows you, and GET /api/v1/hazards/nearby/ is asked for hazards
// within 100 m. Each hazard is announced once: an on-screen toast, a vibration and, if
// allowed, a system notification. The screen is kept awake while riding.
//
// Loaded after map.js and uses its shared map, API_BASE and helpers (formatDistance, apiErrorMessage).
(function (global) {
    'use strict';

    // Hazards within this many metres trigger an alert
    const ALERT_DISTANCE_M = 100;

    // Throttle for the API: ask again only after moving this far, or after this long.
    // GPS can update every second. Querying each time would keep the phone's radio busy
    // (the biggest battery drain after the screen) and send the server a PostGIS query
    // per rider per second. At cycling speed (~5 m/s) 25 m is about 5 s of riding, well
    // inside the 100 m alert range, so no hazard is passed before it's checked. The 15 s
    // timer picks up hazards newly reported near a rider who has stopped.
    const MIN_MOVE_M = 25;
    const MIN_INTERVAL_MS = 15000;

    // How long a hazard toast stays on screen
    const TOAST_MS = 8000;

    const RideMode = {
        watchId: null,         // watchPosition id, null when not riding
        position: null,        // Latest L.LatLng from the GPS
        lastQuery: null,       // { latlng, time } of the last API request
        alerted: new Set(),    // Hazard ids already announced this ride
        following: true,       // Keep the map centred on the rider until they pan
        wakeLock: null,        // Screen wake lock sentinel, where supported
        request: null,         // AbortController for the request in progress

        init() {
            this.button = document.getElementById('ride-mode-btn');
            if (!this.button) return;
            this.status = document.getElementById('ride-status');
            this.recentreButton = document.getElementById('ride-recentre-btn');
            this.toasts = document.getElementById('ride-toasts');
            this.layer = L.layerGroup().addTo(map);

            this.button.addEventListener('click', () => this.watchId === null ? this.start() : this.stop());
            this.recentreButton.addEventListener('click', () => this.recentre());

            // Dragging the map, or panning it with the arrow keys, stops it following you
            map.on('dragstart', () => this.stopFollowing());
            map.getContainer().addEventListener('keydown', e => {
                if (e.key.startsWith('Arrow')) this.stopFollowing();
            });

            // Offline pauses the queries; back online asks again straight away (Lab 11 network.js)
            global.addEventListener('offline', () => this.onNetworkChange());
            global.addEventListener('online', () => this.onNetworkChange());

            // The browser drops the wake lock when the tab is hidden; release ours too, and
            // ask again when the rider comes back
            document.addEventListener('visibilitychange', () => {
                if (this.watchId === null) return;
                if (document.hidden) this.releaseWakeLock();
                else this.requestWakeLock();
            });
        },

        setStatus(message, isError = false) {
            this.status.textContent = message;
            this.status.classList.toggle('text-danger', isError);
            this.status.classList.toggle('text-muted', !isError);
        },

        // Starts tracking. watchPosition (not getCurrentPosition as in Lab 11) keeps sending
        // positions as you move, until clearWatch.
        start() {
            if (!('geolocation' in navigator)) {
                this.setStatus('Your browser can\'t share your location, so ride mode isn\'t available.', true);
                return;
            }
            // Browsers only allow geolocation on HTTPS (or localhost)
            if (!global.isSecureContext) {
                this.setStatus('Ride mode needs a secure (HTTPS) connection.', true);
                return;
            }

            this.alerted.clear();
            this.lastQuery = null;
            this.following = true;
            this.setButton(true);
            this.setStatus('Finding your location…');

            this.watchId = navigator.geolocation.watchPosition(
                position => this.onPosition(position),
                error => this.onPositionError(error),
                // maximumAge lets a fix up to 5 s old be reused; timeout reports a lost signal
                { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 }
            );

            this.askNotificationPermission();
            this.requestWakeLock();
        },

        // The Stop button: stop tracking and clear the marker, alerts and wake lock
        stop(message = 'Ride mode off.', isError = false) {
            if (this.watchId !== null) navigator.geolocation.clearWatch(this.watchId);
            if (this.request) this.request.abort();
            this.watchId = null;
            this.position = null;
            this.lastQuery = null;
            this.alerted.clear();
            this.layer.clearLayers();
            this.marker = null;
            this.accuracyCircle = null;
            this.toasts.replaceChildren();
            this.releaseWakeLock();
            this.setButton(false);
            this.recentreButton.classList.add('d-none');
            this.setStatus(message, isError);
        },

        setButton(riding) {
            this.button.textContent = riding ? 'Stop ride mode' : 'Start ride mode';
            this.button.setAttribute('aria-pressed', riding);
            this.button.classList.toggle('btn-warning', riding);
            this.button.classList.toggle('btn-outline-warning', !riding);
        },

        // Each GPS update: move the "you" marker and accuracy circle, follow, maybe query
        onPosition(position) {
            const { latitude, longitude, accuracy } = position.coords;
            const latlng = L.latLng(latitude, longitude);
            const firstFix = !this.position;
            this.position = latlng;

            if (!this.marker) {
                this.accuracyCircle = L.circle(latlng, {
                    radius: accuracy, color: '#2e86c1', weight: 1, fillOpacity: 0.1, interactive: false
                }).addTo(this.layer);
                this.marker = L.circleMarker(latlng, {
                    radius: 8, color: '#fff', weight: 3, fillColor: '#2e86c1', fillOpacity: 1, pane: 'markerPane'
                }).bindTooltip('You').addTo(this.layer);
            } else {
                this.marker.setLatLng(latlng);
                this.accuracyCircle.setLatLng(latlng).setRadius(accuracy);
            }

            if (firstFix) map.setView(latlng, Math.max(map.getZoom(), 16));
            else if (this.following) map.panTo(latlng);

            if (this.shouldQuery(latlng)) this.checkHazards(latlng);
            else this.showRidingStatus();
        },

        // Throttle (see MIN_MOVE_M): the first fix, moved far enough, or waited long enough
        shouldQuery(latlng) {
            if (!navigator.onLine) return false;
            if (!this.lastQuery) return true;
            return map.distance(latlng, this.lastQuery.latlng) > MIN_MOVE_M
                || Date.now() - this.lastQuery.time > MIN_INTERVAL_MS;
        },

        showRidingStatus() {
            if (!navigator.onLine) {
                this.setStatus('You\'re offline. Hazard alerts are paused until you reconnect.', true);
            } else {
                this.setStatus(`Riding. Watching for hazards within ${ALERT_DISTANCE_M} m.`);
            }
        },

        // Asks the API for hazards near the rider. cache: 'no-store' tells the service
        // worker to skip its data cache, as an old copy of nearby hazards is no use here.
        async checkHazards(latlng) {
            this.lastQuery = { latlng, time: Date.now() };
            if (this.request) this.request.abort();
            this.request = new AbortController();

            const params = new URLSearchParams({ lat: latlng.lat, lng: latlng.lng, distance: ALERT_DISTANCE_M });
            try {
                const response = await fetch(`${API_BASE}/hazards/nearby/?${params}`, {
                    cache: 'no-store', signal: this.request.signal
                });
                const data = await response.json().catch(() => ({}));
                if (!response.ok) throw new Error(apiErrorMessage(data, response.status));
                this.alertNew(data.features || []);
                this.showRidingStatus();
            } catch (error) {
                if (error.name === 'AbortError') return;
                // Try again on the next GPS update rather than waiting for the throttle
                this.lastQuery = null;
                const message = error instanceof TypeError ? 'Could not reach the server.' : error.message;
                this.setStatus(`Hazard check failed: ${message} Retrying…`, true);
            }
        },

        // Announces hazards not seen before on this ride. The API returns them nearest first.
        alertNew(hazards) {
            const fresh = hazards.filter(hazard => !this.alerted.has(hazard.id));
            if (!fresh.length) return;
            fresh.forEach(hazard => this.alerted.add(hazard.id));

            // Toasts are added in reverse, each on top, so the nearest ends up first
            fresh.slice().reverse().forEach(hazard => this.showToast(this.alertText(hazard)));

            if ('vibrate' in navigator) navigator.vibrate([200, 100, 200]);
            this.notify(fresh.map(hazard => this.alertText(hazard)).join('\n'));
        },

        // e.g. "Pothole 60 m ahead"
        alertText(hazard) {
            const props = hazard.properties;
            return `${props.hazard_type_display} ${formatDistance(props.distance_m)} ahead`;
        },

        // A toast over the map; role="alert" so screen readers announce it straight away.
        // Built with textContent, so hazard text is never treated as HTML.
        showToast(text) {
            const toast = document.createElement('div');
            toast.className = 'ride-toast';
            toast.setAttribute('role', 'alert');

            const message = document.createElement('span');
            message.textContent = `⚠️ ${text}`;

            const close = document.createElement('button');
            close.type = 'button';
            close.className = 'btn-close btn-close-white btn-sm';
            close.setAttribute('aria-label', 'Dismiss alert');
            close.addEventListener('click', () => toast.remove());

            toast.append(message, close);
            this.toasts.prepend(toast);
            setTimeout(() => toast.remove(), TOAST_MS);
        },

        // Asked once, when ride mode starts. Ride mode works the same if it's refused.
        askNotificationPermission() {
            if ('Notification' in global && Notification.permission === 'default') {
                Notification.requestPermission().catch(() => {});
            }
        },

        // A system notification, so the alert is seen even with the tab in the background.
        // Through the service worker where possible: Android Chrome doesn't allow new Notification().
        async notify(body) {
            if (!('Notification' in global) || Notification.permission !== 'granted') return;
            const options = { body, tag: 'cyclesafe-hazard', icon: '/static/icons/icon-192.png' };
            try {
                const registration = 'serviceWorker' in navigator && await navigator.serviceWorker.getRegistration();
                if (registration) await registration.showNotification('Hazard ahead', options);
                else new Notification('Hazard ahead', options);
            } catch (error) {
                console.warn('Notification failed:', error);
            }
        },

        // Keeps the screen on while riding, where the Screen Wake Lock API is supported
        async requestWakeLock() {
            if (!('wakeLock' in navigator) || this.wakeLock) return;
            try {
                this.wakeLock = await navigator.wakeLock.request('screen');
                this.wakeLock.addEventListener('release', () => { this.wakeLock = null; });
            } catch (error) {
                // Refused, e.g. low battery mode; ride mode still works
                console.warn('Wake lock not available:', error);
            }
        },

        releaseWakeLock() {
            if (this.wakeLock) this.wakeLock.release();
            this.wakeLock = null;
        },

        // Permission denied ends the ride. A lost signal or timeout keeps watching, since
        // watchPosition carries on and the next good fix clears the message.
        onPositionError(error) {
            if (error.code === error.PERMISSION_DENIED) {
                this.stop('Location permission was denied. Allow location for this site to use ride mode.', true);
            } else if (error.code === error.POSITION_UNAVAILABLE) {
                this.setStatus('Position unavailable. Waiting for a GPS signal…', true);
            } else {
                this.setStatus('Still waiting for your location…', true);
            }
        },

        onNetworkChange() {
            if (this.watchId === null) return;
            if (navigator.onLine && this.position) {
                this.lastQuery = null;
                this.checkHazards(this.position);
            } else {
                if (this.request) this.request.abort();
                this.showRidingStatus();
            }
        },

        // Panning stops the map following; the Re-centre button turns it back on
        stopFollowing() {
            if (this.watchId === null || !this.following) return;
            this.following = false;
            this.recentreButton.classList.remove('d-none');
        },

        recentre() {
            this.following = true;
            this.recentreButton.classList.add('d-none');
            if (this.position) map.panTo(this.position);
            this.button.focus();
        }
    };

    global.RideMode = RideMode;
    document.addEventListener('DOMContentLoaded', () => RideMode.init());
})(window);
