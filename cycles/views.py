import json

from django.contrib.gis.geos import Point
from django.shortcuts import render
from django.views.decorators.csrf import ensure_csrf_cookie
from django.views.decorators.http import require_safe
from django_filters.rest_framework import DjangoFilterBackend
from rest_framework import permissions, status, viewsets
from rest_framework.decorators import action, api_view, permission_classes, throttle_classes
from rest_framework.response import Response
from rest_framework.throttling import UserRateThrottle
from rest_framework_gis.filters import InBBoxFilter

from .filters import BikeStationFilter, CycleLaneFilter, HazardReportFilter
from .models import ITM_SRID, Area, BikeStation, CycleLane, HazardReport
from .permissions import IsOwner, IsReporterOrReadOnly
from .routing import DUBLIN_BBOX, RoutingUnavailable, get_bike_routes, score_route
from .serializers import (
    AreaSerializer,
    AreaStatsSerializer,
    BikeStationDistanceSerializer,
    BikeStationSerializer,
    CycleLaneSerializer,
    DangerZoneSerializer,
    HazardReportDistanceSerializer,
    HazardReportSerializer,
    SavedRouteSerializer,
)


# Sends back an error message with a 400 (bad request) status
def error_response(message):
    return Response({"error": message}, status=status.HTTP_400_BAD_REQUEST)


# Reads lat and lng from the request and turns them into a point.
# Returns an error instead if they're missing or out of range.
def parse_search_point(data):
    try:
        lat = float(data["lat"])
        lng = float(data["lng"])
    except (KeyError, TypeError, ValueError):
        return None, error_response("Provide numeric lat and lng values.")

    if not -90 <= lat <= 90 or not -180 <= lng <= 180:
        return None, error_response(
            "Latitude must be between -90 and 90 and longitude between -180 and 180."
        )
    return Point(lng, lat, srid=4326), None


# Reads a number (e.g. distance or limit) from the request, using a default if missing.
# It must be above 0 and no more than the maximum.
def parse_number(data, name, default, maximum):
    try:
        value = float(data.get(name, default))
    except (TypeError, ValueError):
        return None, error_response(f"{name} must be a number.")

    if not 0 < value <= maximum:
        return None, error_response(f"{name} must be greater than 0 and no more than {maximum}.")
    return value, None


# Bike stations at /api/stations/ (read only)
class BikeStationViewSet(viewsets.ReadOnlyModelViewSet):
    queryset = BikeStation.objects.all()
    serializer_class = BikeStationSerializer
    pagination_class = None
    filter_backends = [DjangoFilterBackend, InBBoxFilter]
    filterset_class = BikeStationFilter
    bbox_filter_field = "location"

    
    # Closest stations to a point, with the distance to each
    @action(detail=False, methods=["get"])
    def nearest(self, request):
        point, error = parse_search_point(request.query_params)
        if error:
            return error
        limit, error = parse_number(request.query_params, "limit", 5, 50)
        if error:
            return error

        # Apply any filters first (e.g. has_bikes=true), then find the nearest
        stations = self.filter_queryset(self.get_queryset()).nearest(point, int(limit))
        return Response(BikeStationDistanceSerializer(stations, many=True).data)


# Hazard reports at /api/hazards/
# Anyone can view them; logged-in users can add them; only the reporter can edit or delete
class HazardReportViewSet(viewsets.ModelViewSet):
    queryset = HazardReport.objects.select_related("reported_by")
    serializer_class = HazardReportSerializer
    pagination_class = None
    permission_classes = [permissions.IsAuthenticatedOrReadOnly, IsReporterOrReadOnly]
    filter_backends = [DjangoFilterBackend, InBBoxFilter]
    filterset_class = HazardReportFilter
    bbox_filter_field = "location"

    # Record the logged-in user as the reporter of a new hazard
    def perform_create(self, serializer):
        serializer.save(reported_by=self.request.user)

    @action(detail=False, methods=["get"])
    def nearby(self, request):
        point, error = parse_search_point(request.query_params)
        if error:
            return error
        distance, error = parse_number(request.query_params, "distance", 500, 5000)
        if error:
            return error

        hazards = self.filter_queryset(self.get_queryset()).within_distance(point, distance)
        return Response(HazardReportDistanceSerializer(hazards, many=True).data)

    # /api/hazards/near_lanes/?distance=50
    # Hazards within a distance (in metres) of any cycle lane
    @action(detail=False, methods=["get"])
    def near_lanes(self, request):
        distance, error = parse_number(request.query_params, "distance", 50, 1000)
        if error:
            return error

        hazards = self.filter_queryset(self.get_queryset()).near_lanes(distance)
        return Response(self.get_serializer(hazards, many=True).data)

    # /api/hazards/danger_zones/?buffer=25
    # A circle (polygon) of the given radius in metres around each hazard
    @action(detail=False, methods=["get"])
    def danger_zones(self, request):
        buffer, error = parse_number(request.query_params, "buffer", 25, 200)
        if error:
            return error

        hazards = self.filter_queryset(self.get_queryset()).with_danger_zone(buffer)
        return Response(DangerZoneSerializer(hazards, many=True).data)


# Cycle lanes at /api/lanes/ (read only)
class CycleLaneViewSet(viewsets.ReadOnlyModelViewSet):
    queryset = CycleLane.objects.all()
    serializer_class = CycleLaneSerializer
    pagination_class = None
    filter_backends = [DjangoFilterBackend, InBBoxFilter]
    filterset_class = CycleLaneFilter
    bbox_filter_field = "geometry"
    bbox_filter_include_overlapping = True  # Include lanes that are partly inside the box

    # /api/lanes/at_risk/?buffer=25
    # Lanes that pass through the danger zone of at least one hazard
    @action(detail=False, methods=["get"])
    def at_risk(self, request):
        buffer, error = parse_number(request.query_params, "buffer", 25, 200)
        if error:
            return error

        lanes = self.filter_queryset(self.get_queryset()).at_risk(buffer)
        return Response(self.get_serializer(lanes, many=True).data)


# Areas at /api/areas/ (read only)
class AreaViewSet(viewsets.ReadOnlyModelViewSet):
    queryset = Area.objects.all()
    serializer_class = AreaSerializer
    pagination_class = None
    filter_backends = [InBBoxFilter]
    bbox_filter_field = "geometry"
    bbox_filter_include_overlapping = True

    # Hazard count and cycle lane length for every area
    def areas_with_stats(self):
        return self.filter_queryset(self.get_queryset()).with_hazard_counts().with_lane_lengths()

    # /api/areas/hazard_counts/
    # Every area with the number of hazards inside it, most hazards first
    @action(detail=False, methods=["get"])
    def hazard_counts(self, request):
        areas = self.areas_with_stats().order_by("-hazard_count", "name")
        return Response(AreaStatsSerializer(areas, many=True).data)

    # /api/areas/lane_lengths/
    # Every area with the length of cycle lane inside it, most lanes first
    @action(detail=False, methods=["get"])
    def lane_lengths(self, request):
        areas = self.areas_with_stats().order_by("-lane_length", "name")
        return Response(AreaStatsSerializer(areas, many=True).data)


# Reads a [lng, lat] pair (e.g. "from" or "to") from the request body into a point.
# Returns an error instead if it's missing, not two numbers, or outside Dublin.
def parse_route_point(data, name):
    value = data.get(name)
    try:
        lng, lat = (float(v) for v in value)
    except (TypeError, ValueError):
        return None, error_response(f"{name} must be a [lng, lat] pair of numbers.")

    min_lng, min_lat, max_lng, max_lat = DUBLIN_BBOX
    if not (min_lng <= lng <= max_lng and min_lat <= lat <= max_lat):
        return None, error_response(f"{name} must be inside Dublin.")
    return Point(lng, lat, srid=4326), None


# Limits route scoring per user (or per IP address if logged out), as each request
# calls the public routing server. The rate is set in settings.DEFAULT_THROTTLE_RATES.
class RouteScoreThrottle(UserRateThrottle):
    scope = "route_score"


# POST /api/routes/score/ with {"from": [lng, lat], "to": [lng, lat]}
# Gets bike routes between the points from OSRM and scores each one for safety in PostGIS
# (see routing.score_route). Returns the routes as GeoJSON, safest first. Anyone can use it.
@api_view(["POST"])
@permission_classes([permissions.AllowAny])
@throttle_classes([RouteScoreThrottle])
def score_routes(request):
    start, error = parse_route_point(request.data, "from")
    if error:
        return error
    end, error = parse_route_point(request.data, "to")
    if error:
        return error

    try:
        routes = get_bike_routes(start, end)
    except RoutingUnavailable as e:
        # Our own message, never the underlying error text
        return Response({"error": str(e)}, status=status.HTTP_503_SERVICE_UNAVAILABLE)

    scored = [{**route, **score_route(route["geometry"])} for route in routes]
    # Safest first; the shorter route wins a tie
    scored.sort(key=lambda r: (-r["score"], r["distance_m"]))

    features = [
        {
            "type": "Feature",
            "geometry": json.loads(route["geometry"].geojson),
            "properties": {
                "rank": rank,
                "score": round(route["score"], 1),
                "hazard_count": route["hazard_count"],
                "lane_share": round(route["lane_share"], 3),
                "distance_m": round(route["distance_m"]),
                "duration_s": round(route["duration_s"]),
            },
        }
        for rank, route in enumerate(scored, start=1)
    ]
    return Response({"type": "FeatureCollection", "features": features})


# Saved routes at /api/saved-routes/
# Logged-in users can save, list and delete their own routes; other users' routes are hidden (404)
class SavedRouteViewSet(viewsets.ModelViewSet):
    serializer_class = SavedRouteSerializer
    pagination_class = None
    permission_classes = [permissions.IsAuthenticated, IsOwner]
    http_method_names = ["get", "post", "delete", "head", "options"]

    # Only the logged-in user's routes
    def get_queryset(self):
        return self.request.user.saved_routes.all()

    # Record the owner and work out the safety score and length on the server
    def perform_create(self, serializer):
        geometry = serializer.validated_data["geometry"]
        serializer.save(
            owner=self.request.user,
            safety_score=round(score_route(geometry)["score"], 1),
            # Length in metres, measured in ITM rather than degrees
            distance_m=round(geometry.transform(ITM_SRID, clone=True).length, 1),
        )


# The map page. ensure_csrf_cookie gives the browser the token map.js needs
# to send when reporting, editing or deleting hazards.
@ensure_csrf_cookie
def index(request):
    user = request.user
    context = {
        "total_stations": BikeStation.objects.count(),
        "total_hazards": HazardReport.objects.count(),
        "total_lanes": CycleLane.objects.count(),
        "total_areas": Area.objects.count(),
        "hazard_types": HazardReport.HazardType.choices,
        "lane_types": CycleLane.LaneType.choices,
        # Who is logged in, passed to map.js so it knows whether to show edit/delete buttons
        "map_config": {
            "isAuthenticated": user.is_authenticated,
            "username": user.get_username() if user.is_authenticated else None,
            "isStaff": user.is_staff,
        },
    }
    return render(request, "cycles/index.html", context)


# Shown by the service worker when a page can't load because there's no connection.
# The service worker saves it when the app is installed, so it never needs the server offline.
@require_safe
def offline(request):
    return render(request, "cycles/offline.html")
