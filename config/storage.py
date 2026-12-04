from django.contrib.staticfiles import storage


class ManifestStaticFilesStorage(storage.ManifestStaticFilesStorage):
    """
    Django's hashed static file storage, with ES module imports rewritten too.

    collectstatic renames api.js to api.<hash>.js. Without this, main.js's
    `import ... from './api.js';` would load the unhashed copy, which the service
    worker hasn't cached, so the map would break offline. With it, the import becomes
    `from "./api.<hash>.js";`, matching the precached file. Every import must end in ";".
    """

    support_js_module_import_aggregation = True
