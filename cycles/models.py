
from django.conf import settings
from django.contrib.gis.db import models
from django.contrib.postgres.indexes import GistIndex
from django.contrib.gis.db.models.functions import (
    Distance, GeometryDistance, Intersection, Length, Transform,
)
from django.contrib.gis.measure import D
from django.db.models import (
    CheckConstraint, Exists, ExpressionWrapper, F, FloatField, Func, IntegerField, OuterRef, Subquery,
)
from django.db.models.functions import Coalesce

# Metres per degree used to turn a distance in metres into a search radius in
# degrees for the index-friendly dwithin prefilter. One degree of longitude is
# about 66.4 km at Dublin's latitude (53.35°N) and shrinks further north; a
# degree of latitude is about 111 km. Using a smaller figure than either makes
# the radius in degrees too big, so the prefilter over-includes and never misses.
# 65 km is safe as far north as about 54.2°N. The exact metre check then removes the extras.
METRES_PER_DEGREE = 65_000

# Irish Transverse Mercator (EPSG:2157). Its units are metres and it is accurate
# across Ireland, so buffers are made in it and then turned back into WGS84 (4326).
ITM_SRID = 2157


# PostGIS ST_Buffer. Django only has a Python (GEOS) buffer, not a database one.
# The distance is in the units of the input geometry, so give it ITM geometry for metres.
class Buffer(Func):
    function = "ST_Buffer"
    output_field = models.GeometryField(srid=ITM_SRID)

# Geometry fields use spatial_index=False and declare a named GiST index in Meta
# instead, so the index names are predictable and visible in the model.


# Spatial queries for each model


class BikeStationQuerySet(models.QuerySet):
    # Only stations with at least one bike
    def with_bikes(self):
        return self.filter(available_bikes__gt=0)

    # Nearest stations to a point
    def nearest(self, point, limit=5):
        # Use the spatial index to get a few close candidates quickly, then sort them
        # by real distance in metres, as the index measures in degrees
        candidates = self.order_by(GeometryDistance("location", point)).values("pk")[: limit * 4]
        return (
            self.model.objects.filter(pk__in=candidates)
            .annotate(distance=Distance("location", point))
            .order_by("distance")[:limit]
        )


class HazardReportQuerySet(models.QuerySet):
    # Hazards within a distance of a point, closest first.
    # dwithin (in degrees) uses the spatial index to find candidates, then
    # distance_lte keeps only those truly within the distance in metres.
    def within_distance(self, point, metres):
        return (
            self.filter(location__dwithin=(point, metres / METRES_PER_DEGREE))
            .filter(location__distance_lte=(point, D(m=metres)))
            .annotate(distance=Distance("location", point))
            .order_by("distance")
        )

    # Hazards within a distance of any cycle lane.
    # Same idea: dwithin finds nearby lanes with the index, distance_lte checks the metres.
    def near_lanes(self, metres):
        lanes_nearby = CycleLane.objects.filter(
            geometry__dwithin=(OuterRef("location"), metres / METRES_PER_DEGREE),
            geometry__distance_lte=(OuterRef("location"), D(m=metres)),
        )
        return self.filter(Exists(lanes_nearby))

    # Adds "zone": a circle of the given radius in metres around each hazard.
    # The point is moved into ITM so the buffer is in metres, then back to 4326 for the map.
    def with_danger_zone(self, metres):
        return self.annotate(zone=Transform(Buffer(Transform("location", ITM_SRID), metres), 4326))


class CycleLaneQuerySet(models.QuerySet):
    # Lanes that pass through at least one hazard's danger zone.
    # dwithin (in degrees) uses the hazard index to find candidates, then the
    # lane must intersect the buffered zone itself.
    def at_risk(self, metres):
        zones_touching = HazardReport.objects.with_danger_zone(metres).filter(
            location__dwithin=(OuterRef("geometry"), metres / METRES_PER_DEGREE),
            zone__intersects=OuterRef("geometry"),
        )
        return self.filter(Exists(zones_touching))


class AreaQuerySet(models.QuerySet):
    # Number of hazards inside each area
    def with_hazard_counts(self):
        hazards_inside = (
            HazardReport.objects.filter(location__within=OuterRef("geometry"))
            .order_by()
            .annotate(count=Func(F("id"), function="COUNT"))
            .values("count")
        )
        return self.annotate(hazard_count=Subquery(hazards_inside, output_field=IntegerField()))

    # Length of cycle lane inside each area, in metres.
    # Each lane is cut at the area boundary and only the part inside is measured.
    def with_lane_lengths(self):
        # Tells Django the outer area's geometry is a geometry, so it can be used in Intersection
        area_geometry = ExpressionWrapper(OuterRef("geometry"), output_field=models.GeometryField(srid=4326))
        lanes_inside = (
            CycleLane.objects.filter(geometry__intersects=OuterRef("geometry"))
            .order_by()
            .annotate(total=Func(Length(Intersection("geometry", area_geometry)),
                                 function="SUM", output_field=FloatField()))
            .values("total")
        )
        return self.annotate(lane_length=Coalesce(Subquery(lanes_inside, output_field=FloatField()), 0.0))


class BikeStation(models.Model):
    station_id = models.CharField(max_length=50, unique=True)
    name = models.CharField(max_length=200)
    capacity = models.PositiveIntegerField(default=0)
    available_bikes = models.PositiveIntegerField(default=0)
    available_stands = models.PositiveIntegerField(default=0)
    last_updated = models.DateTimeField(null=True, blank=True)
    location = models.PointField(srid=4326, spatial_index=False)

    objects = BikeStationQuerySet.as_manager()

    class Meta:
        ordering = ["name"]
        indexes = [GistIndex(fields=["location"], name="station_location_gist")]
        constraints = [
            # A station can't have more bikes than docks
            CheckConstraint(
                condition=models.Q(available_bikes__lte=F("capacity")),
                name="station_bikes_lte_capacity",
            ),
        ]

    def __str__(self):
        return self.name


class HazardReport(models.Model):
    class HazardType(models.TextChoices):
        POTHOLE = "pothole", "Pothole"
        POOR_VISIBILITY = "poor_visibility", "Poor visibility on turn"
        DANGEROUS_JUNCTION = "dangerous_junction", "Dangerous junction"
        OBSTRUCTION = "obstruction", "Obstruction"
        OTHER = "other", "Other"

    hazard_type = models.CharField(max_length=30, choices=HazardType.choices, db_index=True)
    description = models.TextField(blank=True)
    reported_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="hazard_reports",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)
    location = models.PointField(srid=4326, spatial_index=False)

    objects = HazardReportQuerySet.as_manager()

    class Meta:
        ordering = ["-created_at"]
        indexes = [
            GistIndex(fields=["location"], name="hazard_location_gist"),
            # Newest-first listing matches the default ordering
            models.Index(fields=["-created_at"], name="hazard_created_at_desc"),
        ]

    def __str__(self):
        return f"{self.get_hazard_type_display()} ({self.created_at:%Y-%m-%d})"


class CycleLane(models.Model):
    class LaneType(models.TextChoices):
        SEGREGATED = "segregated", "Segregated"
        PAINTED = "painted", "Painted"
        SHARED = "shared", "Shared / bus lane"
        GREENWAY = "greenway", "Greenway"
        OTHER = "other", "Other"

    name = models.CharField(max_length=200, blank=True)
    lane_type = models.CharField(
        max_length=20, choices=LaneType.choices, default=LaneType.OTHER
    )
    source = models.CharField(max_length=100, blank=True)
    geometry = models.LineStringField(srid=4326, spatial_index=False)

    objects = CycleLaneQuerySet.as_manager()

    class Meta:
        indexes = [GistIndex(fields=["geometry"], name="lane_geometry_gist")]

    def __str__(self):
        return self.name or f"Cycle lane {self.pk}"


class Area(models.Model):
    name = models.CharField(max_length=200)
    code = models.CharField(max_length=50, blank=True)
    geometry = models.MultiPolygonField(srid=4326, spatial_index=False)

    objects = AreaQuerySet.as_manager()

    class Meta:
        ordering = ["name"]
        indexes = [GistIndex(fields=["geometry"], name="area_geometry_gist")]

    def __str__(self):
        return self.name


# A route a user has saved, with its safety score and length
class SavedRoute(models.Model):
    owner = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="saved_routes",
    )
    name = models.CharField(max_length=200)
    geometry = models.LineStringField(srid=4326, spatial_index=False)
    safety_score = models.FloatField(null=True, blank=True)
    distance_m = models.FloatField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-created_at"]
        indexes = [GistIndex(fields=["geometry"], name="savedroute_geometry_gist")]

    def __str__(self):
        return self.name
