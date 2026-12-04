import json

from django.contrib.gis.geos import Point
from django.http import HttpResponsePermanentRedirect
from django.shortcuts import render
from django.views.decorators.csrf import csrf_exempt, ensure_csrf_cookie
from django.views.decorators.http import require_safe
from django_filters.rest_framework import DjangoFilterBackend
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import (
    OpenApiExample, OpenApiParameter, OpenApiResponse, extend_schema, extend_schema_view,
)
from rest_framework import permissions, status, viewsets
from rest_framework.decorators import action, api_view, permission_classes, throttle_classes
from rest_framework.response import Response
from rest_framework.throttling import UserRateThrottle

from .exceptions import ServiceUnavailable, error_body
from .filters import BBoxFilter, BikeStationFilter, CycleLaneFilter, HazardReportFilter
from .models import ITM_SRID, Area, BikeStation, CycleLane, HazardReport, SavedRoute
from .permissions import IsOwner, IsReporterOrReadOnly
from .routing import DUBLIN_BBOX, RoutingUnavailable, get_bike_routes, score_route
from .serializers import (
    AreaSerializer,
    AreaStatsSerializer,
    BikeStationDistanceSerializer,
    BikeStationSerializer,
    CycleLaneSerializer,
    DangerZoneSerializer,
    ErrorSerializer,
    HazardReportDistanceSerializer,
    HazardReportSerializer,
    RouteScoreRequestSerializer,
    SavedRouteSerializer,
)


# Sends back an error message with a 400 (bad request) status, in the API's shared
# error format (see exceptions.py)
def error_response(message):
    return Response(error_body("invalid", message), status=status.HTTP_400_BAD_REQUEST)


# API documentation (drf-spectacular, Lab 3). Query parameters read by hand in the
# actions below are listed here, so Swagger UI shows them with their limits.
LAT_PARAM = OpenApiParameter("lat", OpenApiTypes.NUMBER, required=True, description="Latitude (WGS84), e.g. 53.3306")
LNG_PARAM = OpenApiParameter("lng", OpenApiTypes.NUMBER, required=True, description="Longitude (WGS84), e.g. -6.2652")


def metres_param(name, default, maximum, description):
    return OpenApiParameter(
        name, OpenApiTypes.NUMBER, description=f"{description} in metres (default {default}, max {maximum})"
    )


BUFFER_PARAM = metres_param("buffer", 25, 200, "Danger zone radius")
BAD_INPUT = OpenApiResponse(ErrorSerializer, description="Invalid or missing parameter")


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


# Bike stations at /api/v1/stations/ (read only)
@extend_schema_view(
    list=extend_schema(summary="List bike stations",
                       description="Dublin Bikes stations as GeoJSON, with live bike and stand counts."),
    retrieve=extend_schema(summary="Get one bike station"),
)
class BikeStationViewSet(viewsets.ReadOnlyModelViewSet):
    queryset = BikeStation.objects.all()
    serializer_class = BikeStationSerializer
    pagination_class = None
    filter_backends = [DjangoFilterBackend, BBoxFilter]
    filterset_class = BikeStationFilter
    bbox_filter_field = "location"

    # Closest stations to a point, with the distance to each
    @extend_schema(
        summary="Nearest bike stations",
        description="Stations closest to a point, nearest first, each with distance_m. "
                    "The list filters (e.g. has_bikes=true) apply first.",
        parameters=[LAT_PARAM, LNG_PARAM,
                    OpenApiParameter("limit", OpenApiTypes.INT, description="How many stations (default 5, max 50)")],
        responses={200: BikeStationDistanceSerializer(many=True), 400: BAD_INPUT},
    )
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


# Hazard reports at /api/v1/hazards/
# Anyone can view them; logged-in users can add them; only the reporter can edit or delete
@extend_schema_view(
    list=extend_schema(summary="List hazard reports", description="All hazard reports as GeoJSON points."),
    retrieve=extend_schema(summary="Get one hazard report"),
    create=extend_schema(summary="Report a hazard",
                         description="Login required. The reporter and dates are set by the server."),
    update=extend_schema(summary="Replace a hazard report", description="Reporter only."),
    partial_update=extend_schema(summary="Edit a hazard report", description="Reporter only."),
    destroy=extend_schema(summary="Delete a hazard report", description="Reporter only."),
)
class HazardReportViewSet(viewsets.ModelViewSet):
    queryset = HazardReport.objects.select_related("reported_by")
    serializer_class = HazardReportSerializer
    pagination_class = None
    permission_classes = [permissions.IsAuthenticatedOrReadOnly, IsReporterOrReadOnly]
    filter_backends = [DjangoFilterBackend, BBoxFilter]
    filterset_class = HazardReportFilter
    bbox_filter_field = "location"

    # Record the logged-in user as the reporter of a new hazard
    def perform_create(self, serializer):
        serializer.save(reported_by=self.request.user)

    # /api/v1/hazards/nearby/?lat=53.3306&lng=-6.2652&distance=500
    # Hazards within a distance of a point, nearest first (used by ride mode too)
    @extend_schema(
        summary="Hazards near a point",
        description="Hazards within a radius of a point, nearest first, each with distance_m "
                    "(PostGIS ST_DWithin with the spatial index).",
        parameters=[LAT_PARAM, LNG_PARAM, metres_param("distance", 500, 5000, "Search radius")],
        responses={200: HazardReportDistanceSerializer(many=True), 400: BAD_INPUT},
    )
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

    # /api/v1/hazards/near_lanes/?distance=50
    # Hazards within a distance (in metres) of any cycle lane
    @extend_schema(
        summary="Hazards near cycle lanes",
        description="Hazards within a distance of any cycle lane.",
        parameters=[metres_param("distance", 50, 1000, "Distance from a lane")],
        responses={200: HazardReportSerializer(many=True), 400: BAD_INPUT},
    )
    @action(detail=False, methods=["get"])
    def near_lanes(self, request):
        distance, error = parse_number(request.query_params, "distance", 50, 1000)
        if error:
            return error

        hazards = self.filter_queryset(self.get_queryset()).near_lanes(distance)
        return Response(self.get_serializer(hazards, many=True).data)

    # /api/v1/hazards/danger_zones/?buffer=25
    # A circle (polygon) of the given radius in metres around each hazard
    @extend_schema(
        summary="Hazard danger zones",
        description="Each hazard as a circle polygon of the given radius (ST_Buffer in Irish "
                    "Transverse Mercator, so the radius is in real metres).",
        parameters=[BUFFER_PARAM],
        # Described as plain GeoJSON: the polygon is a query annotation, not a model field,
        # so drf-spectacular can't read its type from the model
        responses={
            200: OpenApiResponse(OpenApiTypes.OBJECT,
                                 description="GeoJSON FeatureCollection of hazard polygons"),
            400: BAD_INPUT,
        },
    )
    @action(detail=False, methods=["get"])
    def danger_zones(self, request):
        buffer, error = parse_number(request.query_params, "buffer", 25, 200)
        if error:
            return error

        hazards = self.filter_queryset(self.get_queryset()).with_danger_zone(buffer)
        return Response(DangerZoneSerializer(hazards, many=True).data)


# Cycle lanes at /api/v1/lanes/ (read only)
@extend_schema_view(
    list=extend_schema(summary="List cycle lanes", description="Cycle lanes as GeoJSON lines."),
    retrieve=extend_schema(summary="Get one cycle lane"),
)
class CycleLaneViewSet(viewsets.ReadOnlyModelViewSet):
    queryset = CycleLane.objects.all()
    serializer_class = CycleLaneSerializer
    pagination_class = None
    filter_backends = [DjangoFilterBackend, BBoxFilter]
    filterset_class = CycleLaneFilter
    bbox_filter_field = "geometry"
    bbox_filter_include_overlapping = True  # Include lanes that are partly inside the box

    # /api/v1/lanes/at_risk/?buffer=25
    # Lanes that pass through the danger zone of at least one hazard
    @extend_schema(
        summary="Cycle lanes at risk",
        description="Lanes that pass through the danger zone of at least one hazard.",
        parameters=[BUFFER_PARAM],
        responses={200: CycleLaneSerializer(many=True), 400: BAD_INPUT},
    )
    @action(detail=False, methods=["get"])
    def at_risk(self, request):
        buffer, error = parse_number(request.query_params, "buffer", 25, 200)
        if error:
            return error

        lanes = self.filter_queryset(self.get_queryset()).at_risk(buffer)
        return Response(self.get_serializer(lanes, many=True).data)


# Areas at /api/v1/areas/ (read only)
@extend_schema_view(
    list=extend_schema(summary="List areas", description="Electoral areas as GeoJSON polygons."),
    retrieve=extend_schema(summary="Get one area"),
)
class AreaViewSet(viewsets.ReadOnlyModelViewSet):
    queryset = Area.objects.all()
    serializer_class = AreaSerializer
    pagination_class = None
    filter_backends = [BBoxFilter]
    bbox_filter_field = "geometry"
    bbox_filter_include_overlapping = True

    # Hazard count and cycle lane length for every area
    def areas_with_stats(self):
        return self.filter_queryset(self.get_queryset()).with_hazard_counts().with_lane_lengths()

    # /api/v1/areas/hazard_counts/
    # Every area with the number of hazards inside it, most hazards first
    @extend_schema(
        summary="Hazards per area",
        description="Every area with hazard_count (ST_Within) and lane_length_km, most hazards first.",
        responses=AreaStatsSerializer(many=True),
    )
    @action(detail=False, methods=["get"])
    def hazard_counts(self, request):
        areas = self.areas_with_stats().order_by("-hazard_count", "name")
        return Response(AreaStatsSerializer(areas, many=True).data)

    # /api/v1/areas/lane_lengths/
    # Every area with the length of cycle lane inside it, most lanes first
    @extend_schema(
        summary="Cycle lane length per area",
        description="Every area with lane_length_km (ST_Intersection + ST_Length) and hazard_count, "
                    "most lane first.",
        responses=AreaStatsSerializer(many=True),
    )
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


# POST /api/v1/routes/score/ with {"from": [lng, lat], "to": [lng, lat]}
# Gets bike routes between the points from OSRM and scores each one for safety in PostGIS
# (see routing.score_route). Returns the routes as GeoJSON, safest first. Anyone can use it.
@extend_schema(
    summary="Score bike routes for safety",
    description="Gets up to four bike routes between two points in Dublin and scores each "
                "out of 100: points off for hazards within 25 m of the route and for time off "
                "cycle lanes. Returns a GeoJSON FeatureCollection, safest first. "
                "Limited to 20 requests a minute per user or IP address.",
    request=RouteScoreRequestSerializer,
    responses={
        200: OpenApiResponse(OpenApiTypes.OBJECT, description="GeoJSON FeatureCollection of scored routes"),
        400: BAD_INPUT,
        429: OpenApiResponse(ErrorSerializer, description="Too many requests"),
        503: OpenApiResponse(ErrorSerializer, description="Routing server unavailable"),
    },
    examples=[
        OpenApiExample(
            "Heuston Station to Grand Canal Dock",
            value={"from": [-6.2925, 53.3464], "to": [-6.2389, 53.3396]},
            request_only=True,
        ),
        OpenApiExample(
            "Scored routes",
            value={"type": "FeatureCollection", "features": [{
                "type": "Feature",
                "geometry": {"type": "LineString", "coordinates": [[-6.2925, 53.3464], [-6.2389, 53.3396]]},
                "properties": {"rank": 1, "score": 82.5, "hazard_count": 1, "lane_share": 0.64,
                               "distance_m": 4120, "duration_s": 960},
            }]},
            response_only=True,
            status_codes=["200"],
        ),
    ],
)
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
        # Our own message, never the underlying error text. The exception handler turns
        # this into a 503 in the shared error format.
        raise ServiceUnavailable(str(e))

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


# Saved routes at /api/v1/saved-routes/
# Logged-in users can save, list and delete their own routes; other users' routes are hidden (404)
@extend_schema_view(
    list=extend_schema(summary="List my saved routes", description="Login required. Only your own routes."),
    retrieve=extend_schema(summary="Get one of my saved routes"),
    create=extend_schema(summary="Save a route",
                         description="Login required. Send a GeoJSON LineString feature with a name; "
                                     "the server works out safety_score and distance_m."),
    destroy=extend_schema(summary="Delete one of my saved routes"),
)
class SavedRouteViewSet(viewsets.ModelViewSet):
    serializer_class = SavedRouteSerializer
    pagination_class = None
    permission_classes = [permissions.IsAuthenticated, IsOwner]
    http_method_names = ["get", "post", "delete", "head", "options"]

    # Only the logged-in user's routes. The API docs build the schema with no user
    # logged in, so they get an empty queryset just to read the model from.
    def get_queryset(self):
        if getattr(self, "swagger_fake_view", False):
            return SavedRoute.objects.none()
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


# The map page. ensure_csrf_cookie gives the browser the token api.js needs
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
        # Who is logged in, passed to the map page (layers.js) so hazards.js knows whether to show edit/delete buttons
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


# Old links: /api/<anything> redirects to the same path under /api/v1/, query string kept.
# 308 (not 301) so browsers repeat POST, PATCH and DELETE with the same body instead of
# turning them into a GET. csrf_exempt is safe here because nothing changes: the real
# endpoint under /api/v1/ still checks the CSRF token.
@csrf_exempt
def legacy_api_redirect(request, rest=""):
    url = f"/api/v1/{rest}"
    if request.META.get("QUERY_STRING"):
        url += f"?{request.META['QUERY_STRING']}"
    response = HttpResponsePermanentRedirect(url)
    response.status_code = 308
    return response
