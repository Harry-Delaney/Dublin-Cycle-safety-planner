import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent

SECRET_KEY = os.environ["DJANGO_SECRET_KEY"]
DEBUG = os.environ.get("DJANGO_DEBUG", "False") == "True"
ALLOWED_HOSTS = os.environ.get("DJANGO_ALLOWED_HOSTS", "localhost").split(",")
# Extra origins allowed to send POSTs, e.g. "https://cyclesafe.example.ie" (comma-separated, with the scheme).
# Empty by default: same-site requests already pass because Nginx passes on the browser's Host.
CSRF_TRUSTED_ORIGINS = [
    origin.strip() for origin in os.environ.get("DJANGO_CSRF_TRUSTED_ORIGINS", "").split(",") if origin.strip()
]

INSTALLED_APPS = [
    "django.contrib.admin",
    "django.contrib.auth",
    "django.contrib.contenttypes",
    "django.contrib.sessions",
    "django.contrib.messages",
    "django.contrib.staticfiles",
    "django.contrib.gis",
    "rest_framework",
    "rest_framework_gis",
    "django_filters",
    "drf_spectacular",  # OpenAPI schema and Swagger UI (Lab 3)
    "cycles",
]

MIDDLEWARE = [
    "django.middleware.security.SecurityMiddleware",
    "django.contrib.sessions.middleware.SessionMiddleware",
    "django.middleware.common.CommonMiddleware",
    "django.middleware.csrf.CsrfViewMiddleware",
    "django.contrib.auth.middleware.AuthenticationMiddleware",
    "django.contrib.messages.middleware.MessageMiddleware",
]

ROOT_URLCONF = "config.urls"

TEMPLATES = [
    {
        "BACKEND": "django.template.backends.django.DjangoTemplates",
        "DIRS": [BASE_DIR / "templates"],
        "APP_DIRS": True,
        "OPTIONS": {
            "context_processors": [
                "django.template.context_processors.debug",
                "django.template.context_processors.request",
                "django.contrib.auth.context_processors.auth",
                "django.contrib.messages.context_processors.messages",
            ],
        },
    },
]

WSGI_APPLICATION = "config.wsgi.application"

DATABASES = {
    "default": {
        "ENGINE": "django.contrib.gis.db.backends.postgis",
        "NAME": os.environ["POSTGRES_DB"],
        "USER": os.environ["POSTGRES_USER"],
        "PASSWORD": os.environ["POSTGRES_PASSWORD"],
        "HOST": os.environ.get("POSTGRES_HOST", "db"),
        "PORT": os.environ.get("POSTGRES_PORT", "5432"),
    }
}

AUTH_PASSWORD_VALIDATORS = [
    {"NAME": "django.contrib.auth.password_validation.UserAttributeSimilarityValidator"},
    {"NAME": "django.contrib.auth.password_validation.MinimumLengthValidator"},
    {"NAME": "django.contrib.auth.password_validation.CommonPasswordValidator"},
    {"NAME": "django.contrib.auth.password_validation.NumericPasswordValidator"},
]

LANGUAGE_CODE = "en-ie"
TIME_ZONE = "Europe/Dublin"
USE_I18N = True
USE_TZ = True

# Errors from the app (e.g. unexpected API errors, with their traceback) go to the
# container log, so `docker compose logs web` shows them
LOGGING = {
    "version": 1,
    "disable_existing_loggers": False,
    "handlers": {"console": {"class": "logging.StreamHandler"}},
    "loggers": {"cycles": {"handlers": ["console"], "level": "WARNING"}},
}

STATIC_URL = "static/"
STATICFILES_DIRS = [BASE_DIR / "static"]
STATIC_ROOT = BASE_DIR / "staticfiles"

# Static file names include a hash of their contents, so browsers fetch the new CSS and JS after an update.
# The custom storage also rewrites ES module imports to the hashed names (see config/storage.py)
STORAGES = {
    "default": {"BACKEND": "django.core.files.storage.FileSystemStorage"},
    "staticfiles": {"BACKEND": "config.storage.ManifestStaticFilesStorage"},
}

# Go back to the map after logging in or out
LOGIN_REDIRECT_URL = "/"
LOGOUT_REDIRECT_URL = "/"

REST_FRAMEWORK = {
    # Anyone can view data; you must be logged in to add or change it
    "DEFAULT_PERMISSION_CLASSES": [
        "rest_framework.permissions.IsAuthenticatedOrReadOnly",
    ],
    "DEFAULT_RENDERER_CLASSES": [
        "rest_framework.renderers.JSONRenderer",
        "rest_framework.renderers.BrowsableAPIRenderer",
    ],
    "DEFAULT_FILTER_BACKENDS": [
        "django_filters.rest_framework.DjangoFilterBackend",
    ],
    # Requests allowed per user (or IP address) for throttled views, e.g. route scoring
    "DEFAULT_THROTTLE_RATES": {
        "route_score": "20/min",
    },
    # Every error comes back as {"error": {"code", "message", "details"}} (cycles/exceptions.py)
    "EXCEPTION_HANDLER": "cycles.exceptions.api_exception_handler",
    "DEFAULT_SCHEMA_CLASS": "drf_spectacular.openapi.AutoSchema",
}

# API documentation at /api/v1/docs/ (Lab 3)
SPECTACULAR_SETTINGS = {
    "TITLE": "Cycle Safe API",
    "DESCRIPTION": (
        "Dublin cycling data with spatial queries in PostGIS: bike stations, hazard reports, "
        "cycle lanes and areas as GeoJSON, plus proximity searches, danger zones and route "
        "safety scoring. Anyone can read; adding hazards and saving routes needs a login. "
        'Errors use one format: {"error": {"code", "message", "details"}}.'
    ),
    "VERSION": "1.0.0",
    "SERVE_INCLUDE_SCHEMA": False,  # Don't list the schema endpoint inside the schema
    "SCHEMA_PATH_PREFIX": r"/api/v1",  # Group endpoints by the part after this (stations, hazards...)
}

# In-memory cache for routing results and throttle counts (Lab 7). Each Gunicorn worker
# has its own copy, which is fine here: a miss just means one extra call to the routing server.
CACHES = {
    "default": {
        "BACKEND": "django.core.cache.backends.locmem.LocMemCache",
        "LOCATION": "cyclesafe",
    }
}

# Security settings. Cookies and redirects only require HTTPS when DJANGO_HTTPS=True,
# so the app still works over plain HTTP on localhost.
HTTPS = os.environ.get("DJANGO_HTTPS", "False") == "True"
# Nginx tells Django if HTTPS was used. Safe because Nginx is the only way in (web has no
# published port) and it overwrites X-Forwarded-Proto on every request, so a client can't fake it.
SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")
SECURE_SSL_REDIRECT = HTTPS
SECURE_REDIRECT_EXEMPT = [r"^health/"]  # the healthcheck must not be redirected to HTTPS
SESSION_COOKIE_SECURE = HTTPS
CSRF_COOKIE_SECURE = HTTPS
SECURE_HSTS_SECONDS = 31536000 if HTTPS else 0
SECURE_HSTS_INCLUDE_SUBDOMAINS = HTTPS
SESSION_COOKIE_HTTPONLY = True
# X-Frame-Options, X-Content-Type-Options and Referrer-Policy are sent by Nginx only (see
# nginx/*.conf), so static files, /sw.js and Django responses all get one copy of each.
# The checks that expect them in Django are silenced for that reason.
SECURE_CONTENT_TYPE_NOSNIFF = False  # Django sends it by default
SECURE_REFERRER_POLICY = None
SILENCED_SYSTEM_CHECKS = ["security.W002", "security.W006"]

DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"
