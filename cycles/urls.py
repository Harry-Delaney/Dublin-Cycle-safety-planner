from django.urls import include, path
from rest_framework.routers import DefaultRouter

from .views import (
    AreaViewSet, BikeStationViewSet, CycleLaneViewSet, HazardReportViewSet, SavedRouteViewSet, score_routes,
)

# The router creates the list and detail URLs for each viewset,
# e.g. /api/v1/hazards/ and /api/v1/hazards/5/ (the prefix is set in config/urls.py)
router = DefaultRouter()
router.register(r"stations", BikeStationViewSet)
router.register(r"hazards", HazardReportViewSet)
router.register(r"lanes", CycleLaneViewSet)
router.register(r"areas", AreaViewSet)
# No queryset attribute (it depends on the user), so the basename is given
router.register(r"saved-routes", SavedRouteViewSet, basename="savedroute")

urlpatterns = [
    path("routes/score/", score_routes, name="score_routes"),
    path("", include(router.urls)),
]
