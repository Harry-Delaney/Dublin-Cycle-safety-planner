from django.contrib import admin
from django.urls import include, path, re_path
from drf_spectacular.views import SpectacularAPIView, SpectacularSwaggerView

from cycles.health import ready
from cycles.views import index, legacy_api_redirect, offline

urlpatterns = [
    path("", index, name="index"),  # Map page
    path("offline/", offline, name="offline"),  # Fallback page used by the service worker
    path("health/ready/", ready, name="ready"),  # Docker healthcheck
    path("admin/", admin.site.urls),
    path("accounts/", include("django.contrib.auth.urls")),  # Login and logout pages
    # API version 1. The schema and Swagger UI come before the router so they aren't
    # treated as resources (Lab 3 Part 1)
    path("api/v1/schema/", SpectacularAPIView.as_view(), name="schema"),
    path("api/v1/docs/", SpectacularSwaggerView.as_view(url_name="schema"), name="swagger-ui"),
    path("api/v1/", include("cycles.urls")),
    # Old unversioned links (/api/hazards/ etc.) redirect to /api/v1/. "api/v1" without the
    # slash is left out, so Django's APPEND_SLASH adds it rather than this redirecting it.
    re_path(r"^api/(?!v1$)(?P<rest>.*)$", legacy_api_redirect),
    path("api-auth/", include("rest_framework.urls")),  # Login/logout for the browsable API
]
