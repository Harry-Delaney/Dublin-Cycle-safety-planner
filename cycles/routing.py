import requests
from django.contrib.gis.db.models import Union
from django.contrib.gis.db.models.functions import Intersection, Length, Transform
from django.contrib.gis.geos import LineString
from django.contrib.gis.measure import D
from django.core.cache import cache
from django.db.models import Case, Count, ExpressionWrapper, FloatField, Sum, Value, When
from django.db.models.functions import Coalesce, NullIf

from .models import ITM_SRID, METRES_PER_DEGREE, Buffer, CycleLane, HazardReport

# Bike routing from the public OSRM server run by FOSSGIS (OpenStreetMap Germany).
# "driving" is just the OSRM URL format; the routed-bike server only has the bicycle profile.
OSRM_BIKE_URL = (
    "https://routing.openstreetmap.de/routed-bike/route/v1/driving/{lng1},{lat1};{lng2},{lat2}"
)
# alternatives=3 asks for up to 3 routes besides the main one (4 in total). It is a
# maximum: OSRM only returns alternatives that differ enough, so there are often fewer.
OSRM_PARAMS = {"alternatives": "3", "geometries": "geojson", "overview": "full"}
# The server's usage policy asks clients to say who they are
USER_AGENT = "DublinCycleSafetyPlanner/1.0 (route safety scoring for a Dublin cycling map)"
ROUTE_CACHE_SECONDS = 600  # 10 minutes, as in Lab 7

# Area routes can start and end in (min lng, min lat, max lng, max lat).
# The loaded areas, lanes and hazards cover Dublin City, so this is their extent plus a small margin.
DUBLIN_BBOX = (-6.45, 53.25, -6.05, 53.45)

# Scoring settings (see score_route)
HAZARD_DISTANCE_M = 30  # a hazard this close to the route counts against it
LANE_BUFFER_M = 15      # route within this distance of a lane counts as "on a lane"
LANE_WEIGHT = 100       # points for a route that is 100% on lanes
HAZARD_PENALTY = 10     # points lost per (weighted) hazard
JUNCTION_WEIGHT = 2     # a dangerous junction counts as two hazards


class RoutingUnavailable(Exception):
    """The routing server timed out, gave an error, or found no route."""


def get_bike_routes(start, end):
    """
    Ask OSRM for bike routes from start to end (both Points in 4326).
    Returns a list of {"geometry": LineString, "distance_m": float, "duration_s": float},
    the main route first, then up to 3 alternatives. Raises RoutingUnavailable on failure.
    """
    # Rounded to 4 decimal places (about 10 m) so clicks a few metres apart share a cache entry
    cache_key = "bike_routes_{:.4f}_{:.4f}_{:.4f}_{:.4f}".format(start.x, start.y, end.x, end.y)
    routes = cache.get(cache_key)
    if routes is not None:
        return routes

    url = OSRM_BIKE_URL.format(lng1=start.x, lat1=start.y, lng2=end.x, lat2=end.y)
    try:
        response = requests.get(url, params=OSRM_PARAMS, timeout=5, headers={"User-Agent": USER_AGENT})
        response.raise_for_status()
        data = response.json()
    except (requests.RequestException, ValueError) as e:
        # Timeouts, connection and HTTP errors, or a body that isn't JSON
        raise RoutingUnavailable("The routing service is not responding.") from e

    if data.get("code") != "Ok" or not data.get("routes"):
        raise RoutingUnavailable("No cycle route was found between those points.")

    try:
        routes = [
            {
                "geometry": LineString(route["geometry"]["coordinates"], srid=4326),
                "distance_m": route["distance"],
                "duration_s": route["duration"],
            }
            for route in data["routes"]
        ]
    except (KeyError, TypeError, ValueError) as e:
        raise RoutingUnavailable("The routing service sent an unexpected response.") from e

    # Only successful results are cached, so a failed call is retried next time
    cache.set(cache_key, routes, ROUTE_CACHE_SECONDS)
    return routes


def score_route(line):
    """
    Safety score for a route (a LineString in 4326), worked out in PostGIS.

        score = 100 * lane_share - 10 * weighted_hazards, clamped to 0-100

    lane_share: the fraction of the route's length within 15 m of a cycle lane.
        The route and lanes are moved into ITM (2157, metres), each nearby lane is
        buffered by 15 m, the buffers are merged with ST_Union, and the length of
        the route inside them is divided by the route's full length. 15 m allows for
        lanes drawn on the road edge while the route follows the road centre line.
    weighted_hazards: hazards within 30 m of the route. A dangerous junction counts
        twice, as it is the most serious hazard type; every other type counts once.

    A route entirely on lanes with no hazards scores 100. Each hazard costs 10
    points, so one dangerous junction costs as much as 20% less lane coverage.
    Returns {"score", "hazard_count", "lane_share"}.
    """
    # Hazards near the route. dwithin (in degrees) uses the spatial index to find
    # candidates, then distance_lte keeps only those truly within 30 m.
    hazards = (
        HazardReport.objects
        .filter(location__dwithin=(line, HAZARD_DISTANCE_M / METRES_PER_DEGREE))
        .filter(location__distance_lte=(line, D(m=HAZARD_DISTANCE_M)))
        .aggregate(
            count=Count("id"),
            weighted=Sum(Case(
                When(hazard_type=HazardReport.HazardType.DANGEROUS_JUNCTION, then=JUNCTION_WEIGHT),
                default=1,
            )),
        )
    )

    # Lane coverage. Only lanes near the route are buffered and merged: the dwithin
    # prefilter uses the lane index with the route's bounding box grown by 15 m.
    route_itm = Transform(line, ITM_SRID)
    lane_area = Union(Buffer(Transform("geometry", ITM_SRID), LANE_BUFFER_M))
    lane_share = ExpressionWrapper(
        # NullIf avoids dividing by zero if the route has no length (start and end snapped together)
        Length(Intersection(route_itm, lane_area)) / NullIf(Length(route_itm), Value(0.0)),
        output_field=FloatField(),
    )
    lanes = (
        CycleLane.objects
        .filter(geometry__dwithin=(line, LANE_BUFFER_M / METRES_PER_DEGREE))
        .aggregate(share=Coalesce(lane_share, 0.0))
    )

    share = min(lanes["share"], 1.0)  # guard against tiny rounding above 1
    weighted = hazards["weighted"] or 0
    score = LANE_WEIGHT * share - HAZARD_PENALTY * weighted
    return {
        "score": max(0.0, min(100.0, score)),
        "hazard_count": hazards["count"],
        "lane_share": share,
    }
