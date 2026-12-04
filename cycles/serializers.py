from rest_framework import serializers
from rest_framework_gis.fields import GeometryField
from rest_framework_gis.serializers import GeoFeatureModelSerializer

from .models import Area, BikeStation, CycleLane, HazardReport, SavedRoute


# Each serializer turns a model into a GeoJSON feature: the geometry plus the listed fields

# Bike station
class BikeStationSerializer(GeoFeatureModelSerializer):
    class Meta:
        model = BikeStation
        geo_field = "location"
        fields = [
            "id", "station_id", "name", "capacity", "available_bikes",
            "available_stands", "last_updated",
        ]


# Bike station plus its distance in metres from the search point (used by "nearest")
class BikeStationDistanceSerializer(BikeStationSerializer):

    distance_m = serializers.SerializerMethodField()

    class Meta(BikeStationSerializer.Meta):
        fields = BikeStationSerializer.Meta.fields + ["distance_m"]

    def get_distance_m(self, obj) -> float:
        return round(obj.distance.m, 1)


# Hazard report
class HazardReportSerializer(GeoFeatureModelSerializer):
    # Show the reporter's username, set automatically rather than sent by the user
    reported_by = serializers.StringRelatedField(read_only=True)
    # Readable hazard type, e.g. "Dangerous junction" instead of "dangerous_junction"
    hazard_type_display = serializers.CharField(
        source="get_hazard_type_display", read_only=True
    )

    class Meta:
        model = HazardReport
        geo_field = "location"
        fields = [
            "id", "hazard_type", "hazard_type_display", "description",
            "reported_by", "created_at", "updated_at",
        ]
        read_only_fields = ["created_at", "updated_at"]


# Hazard report plus its distance in metres from the search point (used by "nearby")
class HazardReportDistanceSerializer(HazardReportSerializer):

    distance_m = serializers.SerializerMethodField()

    class Meta(HazardReportSerializer.Meta):
        fields = HazardReportSerializer.Meta.fields + ["distance_m"]

    def get_distance_m(self, obj) -> float:
        return round(obj.distance.m, 1)


# A hazard's danger zone: the buffer polygon instead of the point (used by "danger_zones")
class DangerZoneSerializer(HazardReportSerializer):

    zone = GeometryField(read_only=True)

    class Meta(HazardReportSerializer.Meta):
        geo_field = "zone"
        fields = HazardReportSerializer.Meta.fields + ["zone"]


# Cycle lane
class CycleLaneSerializer(GeoFeatureModelSerializer):
    # Readable lane type, e.g. "Segregated"
    lane_type_display = serializers.CharField(
        source="get_lane_type_display", read_only=True
    )

    class Meta:
        model = CycleLane
        geo_field = "geometry"
        fields = ["id", "name", "lane_type", "lane_type_display", "source"]


# Area (electoral division)
class AreaSerializer(GeoFeatureModelSerializer):
    class Meta:
        model = Area
        geo_field = "geometry"
        fields = ["id", "name", "code"]


# Area plus its hazard count and length of cycle lane in km (used by "hazard_counts" and "lane_lengths")
class AreaStatsSerializer(AreaSerializer):

    hazard_count = serializers.IntegerField(read_only=True)
    lane_length_km = serializers.SerializerMethodField()

    class Meta(AreaSerializer.Meta):
        fields = AreaSerializer.Meta.fields + ["hazard_count", "lane_length_km"]

    def get_lane_length_km(self, obj) -> float:
        return round(obj.lane_length / 1000, 2)


# A user's saved route. The score and length are worked out by the server when it is saved,
# so they can't be faked; the owner is the logged-in user.
class SavedRouteSerializer(GeoFeatureModelSerializer):
    class Meta:
        model = SavedRoute
        geo_field = "geometry"
        fields = ["id", "name", "safety_score", "distance_m", "created_at"]
        read_only_fields = ["safety_score", "distance_m", "created_at"]


# API documentation only: the shape of every error response (see exceptions.py)
class ErrorDetailSerializer(serializers.Serializer):
    code = serializers.CharField(help_text="Fixed error word, e.g. invalid, not_found, throttled")
    message = serializers.CharField(help_text="Readable message to show the user")
    details = serializers.JSONField(allow_null=True, help_text="Field errors, wait time, or null")


class ErrorSerializer(serializers.Serializer):
    error = ErrorDetailSerializer()


# API documentation only: the request body for POST /api/v1/routes/score/
class RouteScoreRequestSerializer(serializers.Serializer):
    # "from" is a Python keyword, so the field is named in the dict below
    to = serializers.ListField(child=serializers.FloatField(), min_length=2, max_length=2,
                               help_text="Destination as [lng, lat], inside Dublin")

    def get_fields(self):
        fields = super().get_fields()
        fields["from"] = serializers.ListField(child=serializers.FloatField(), min_length=2, max_length=2,
                                               help_text="Start as [lng, lat], inside Dublin")
        return {"from": fields.pop("from"), **fields}
