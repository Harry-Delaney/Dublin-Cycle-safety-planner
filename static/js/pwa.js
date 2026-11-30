// Installable app support: registers the service worker, shows the "Install app"
// button when the browser allows it, and shows a banner while offline.
(function (global) {
    'use strict';

    const PWA = {
        installPrompt: null,  // The browser's saved install prompt, if it offered one

        init() {
            this.installButton = document.getElementById('install-app');
            this.offlineBanner = document.getElementById('offline-banner');

            this.registerServiceWorker();
            this.setUpInstallButton();
            this.setUpOfflineBanner();

            // "Try again" buttons, e.g. on the offline page
            document.querySelectorAll('[data-reload]').forEach(button =>
                button.addEventListener('click', () => global.location.reload()));
        },

        // /sw.js is served from the site root so it can control every page
        registerServiceWorker() {
            if (!('serviceWorker' in navigator)) return;
            global.addEventListener('load', () => {
                navigator.serviceWorker.register('/sw.js').catch(error =>
                    console.error('Service worker registration failed:', error));
            });
        },

        // Already running as an installed app (or iOS home-screen app)
        isInstalled() {
            return global.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
        },

        // The button stays hidden unless the browser fires beforeinstallprompt, which it
        // only does when the app can be installed and isn't installed already
        setUpInstallButton() {
            if (!this.installButton || this.isInstalled()) return;

            global.addEventListener('beforeinstallprompt', event => {
                event.preventDefault();  // Keep the prompt for our button instead of the browser's mini bar
                this.installPrompt = event;
                this.installButton.classList.remove('d-none');
            });

            this.installButton.addEventListener('click', async () => {
                if (!this.installPrompt) return;
                this.installPrompt.prompt();
                await this.installPrompt.userChoice;
                this.installPrompt = null;  // A prompt can only be used once
                this.installButton.classList.add('d-none');
            });

            global.addEventListener('appinstalled', () => {
                this.installPrompt = null;
                this.installButton.classList.add('d-none');
            });
        },

        // Banner shown while there's no connection
        setUpOfflineBanner() {
            if (!this.offlineBanner) return;
            const update = () => this.offlineBanner.classList.toggle('d-none', navigator.onLine);
            global.addEventListener('online', update);
            global.addEventListener('offline', update);
            update();
        },
    };

    global.PWA = PWA;
    document.addEventListener('DOMContentLoaded', () => PWA.init());
})(window);
