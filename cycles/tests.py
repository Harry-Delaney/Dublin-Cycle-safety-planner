import json
import math
import os
import tempfile
from io import StringIO
from pathlib import Path
from unittest import mock

import requests
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.contrib.staticfiles.storage import staticfiles_storage
from django.contrib.gis.geos import GEOSGeometry, LineString, MultiPolygon, Point, Polygon
from django.core.management import CommandError, call_command
from django.db import DatabaseError, IntegrityError, transaction
from rest_framework import status
from rest_framework.test import APITestCase

from .models import Area, BikeStation, CycleLane, HazardReport, SavedRoute
from .routing import score_route
from .views import RouteScoreThrottle

# Test location used throughout: O'Connell Bridge, Dublin
LNG, LAT = -6.2592, 53.3473

# Metres in one degree of longitude at the test latitude (WGS84), used to place points a set distance east
METRES_PER_DEGREE_LNG = 66_596


# Bike station endpoints and the "nearest" search
class BikeStationAPITests(APITestCase):
    # Three stations about 70 m, 700 m and 3.5 km east of the test location (one has no bikes)
    @classmethod
    def setUpTestData(cls):
        BikeStation.objects.create(station_id="1", name="Close empty", capacity=10, available_bikes=0,
                                   location=Point(LNG + 0.001, LAT, srid=4326))
        BikeStation.objects.create(station_id="2", name="Medium", capacity=10, available_bikes=4,
                                   location=Point(LNG + 0.01, LAT, srid=4326))
        BikeStation.objects.create(station_id="3", name="Far", capacity=10, available_bikes=9,
                                   location=Point(LNG + 0.05, LAT, srid=4326))

    # The list comes back as GeoJSON with all stations
    def test_list_is_feature_collection(self):
        response = self.client.get("/api/v1/stations/")
        self.assertEqual(response.status_code, status.HTTP_200_OK)
        self.assertEqual(response.data["type"], "FeatureCollection")
        self.assertEqual(len(response.data["features"]), 3)

    # Nearest stations are sorted closest first, with distances in metres
    def test_nearest_orders_by_distance(self):
        response = self.client.get("/api/v1/stations/nearest/", {"lat": LAT, "lng": LNG})
        names = [f["properties"]["name"] for f in response.data["features"]]
        self.assertEqual(names, ["Close empty", "Medium", "Far"])
        self.assertAlmostEqual(response.data["features"][0]["properties"]["distance_m"], 66, delta=5)

    # The north station is closer in degrees but the east one is closer in metres;
    # the east one must come first
    def test_nearest_uses_metres_not_degrees(self):
        north = BikeStation.objects.create(station_id="N", name="North",
                                           location=Point(LNG, LAT + 0.004, srid=4326))
        east = BikeStation.objects.create(station_id="E", name="East",
                                          location=Point(LNG + 0.006, LAT, srid=4326))
        nearest = list(BikeStation.objects.filter(pk__in=[north.pk, east.pk])
                       .nearest(Point(LNG, LAT, srid=4326), limit=2))
        self.assertEqual(nearest, [east, north])

    # has_bikes=true skips the empty station
    def test_nearest_with_bikes_skips_empty_station(self):
        response = self.client.get(
            "/api/v1/stations/nearest/", {"lat": LAT, "lng": LNG, "has_bikes": "true", "limit": 1}
        )
        names = [f["properties"]["name"] for f in response.data["features"]]
        self.assertEqual(names, ["Medium"])

    # Missing coordinates give a 400 error
    def test_nearest_requires_coordinates(self):
        response = self.client.get("/api/v1/stations/nearest/")
        self.assertEqual(response.status_code, status.HTTP_400_BAD_REQUEST)

    # Impossible coordinates (latitude 95) give a 400 error
    def test_nearest_rejects_out_of_range_coordinates(self):
        response = self.client.get("/api/v1/stations/nearest/", {"lat": 95, "lng": LNG})
        self.assertEqual(response.status_code, status.HTTP_400_BAD_REQUEST)


# Hazard endpoints, spatial searches and permissions
class HazardReportAPITests(APITestCase):
    # Two users, one north-south cycle lane, and two hazards about 33 m and 330 m from the lane
    @classmethod
    def setUpTestData(cls):
        User = get_user_model()
        cls.alice = User.objects.create_user("alice", password="pw")
        cls.bob = User.objects.create_user("bob", password="pw")

        CycleLane.objects.create(name="Test lane", geometry=LineString(
            (LNG, LAT - 0.01), (LNG, LAT + 0.01), srid=4326))

        cls.near = HazardReport.objects.create(hazard_type="pothole", reported_by=cls.alice,
                                               location=Point(LNG + 0.0005, LAT, srid=4326))
        cls.far = HazardReport.objects.create(hazard_type="obstruction", reported_by=cls.bob,
                                              location=Point(LNG + 0.005, LAT, srid=4326))

    # Only the hazard within 50 m of the lane is returned; at 500 m both are
    def test_near_lanes_uses_metres(self):
        response = self.client.get("/api/v1/hazards/near_lanes/")
        ids = [f["id"] for f in response.data["features"]]
        self.assertEqual(ids, [self.near.id])

        response = self.client.get("/api/v1/hazards/near_lanes/", {"distance": 500})
        self.assertEqual(len(response.data["features"]), 2)

    # Only hazards within 100 m of the test location are returned
    def test_nearby(self):
        response = self.client.get("/api/v1/hazards/nearby/", {"lat": LAT, "lng": LNG, "distance": 100})
        ids = [f["id"] for f in response.data["features"]]
        self.assertEqual(ids, [self.near.id])

    # Distances of 0 or non-numbers give a 400 error
    def test_distance_must_be_in_range(self):
        response = self.client.get("/api/v1/hazards/near_lanes/", {"distance": 0})
        self.assertEqual(response.status_code, status.HTTP_400_BAD_REQUEST)
        response = self.client.get("/api/v1/hazards/nearby/", {"lat": LAT, "lng": LNG, "distance": "far"})
        self.assertEqual(response.status_code, status.HTTP_400_BAD_REQUEST)

    # Filtering by hazard type
    def test_filter_by_type(self):
        response = self.client.get("/api/v1/hazards/", {"hazard_type": "obstruction"})
        ids = [f["id"] for f in response.data["features"]]
        self.assertEqual(ids, [self.far.id])

    # Logged-out users cannot report hazards
    def test_anonymous_cannot_create(self):
        response = self.client.post("/api/v1/hazards/", self._payload(), format="json")
        self.assertEqual(response.status_code, status.HTTP_403_FORBIDDEN)

    # A logged-in user can report a hazard and is recorded as the reporter
    def test_create_sets_reporter(self):
        self.client.force_authenticate(self.alice)
        response = self.client.post("/api/v1/hazards/", self._payload(), format="json")
        self.assertEqual(response.status_code, status.HTTP_201_CREATED)
        self.assertEqual(response.data["properties"]["reported_by"], "alice")

    # Another user cannot edit the hazard, but the reporter can delete it
    def test_only_reporter_can_edit(self):
        self.client.force_authenticate(self.bob)
        response = self.client.patch(f"/api/v1/hazards/{self.near.id}/", {"description": "x"}, format="json")
        self.assertEqual(response.status_code, status.HTTP_403_FORBIDDEN)

        self.client.force_authenticate(self.alice)
        response = self.client.delete(f"/api/v1/hazards/{self.near.id}/")
        self.assertEqual(response.status_code, status.HTTP_204_NO_CONTENT)

    # A new hazard in GeoJSON format, as the map would send it
    def _payload(self):
        return {
            "type": "Feature",
            "geometry": {"type": "Point", "coordinates": [LNG, LAT]},
            "properties": {"hazard_type": "dangerous_junction", "description": "Blind corner"},
        }


# Edges of the radius search, the station constraint and saved routes
class SpatialEdgeCaseTests(APITestCase):
    # Hazards at 490 m and 510 m east of the test location are either side of a 500 m radius.
    # East is the direction where degrees are shortest, so it tests the dwithin prefilter hardest.
    def test_radius_boundary(self):
        inside = HazardReport.objects.create(hazard_type="pothole", location=Point(
            LNG + 490 / METRES_PER_DEGREE_LNG, LAT, srid=4326))
        HazardReport.objects.create(hazard_type="pothole", location=Point(
            LNG + 510 / METRES_PER_DEGREE_LNG, LAT, srid=4326))

        found = list(HazardReport.objects.within_distance(Point(LNG, LAT, srid=4326), 500))
        self.assertEqual(found, [inside])
        self.assertAlmostEqual(found[0].distance.m, 490, delta=2)

    # The database refuses a station with more bikes than docks
    def test_station_bikes_cannot_exceed_capacity(self):
        with self.assertRaises(IntegrityError), transaction.atomic():
            BikeStation.objects.create(station_id="X", name="Overfull", capacity=10, available_bikes=11,
                                       location=Point(LNG, LAT, srid=4326))
        self.assertFalse(BikeStation.objects.filter(station_id="X").exists())

    # A saved route keeps its line and owner
    def test_saved_route_stores_linestring(self):
        owner = get_user_model().objects.create_user("dave", password="pw")
        line = LineString((LNG, LAT), (LNG + 0.01, LAT), (LNG + 0.01, LAT + 0.01), srid=4326)
        SavedRoute.objects.create(owner=owner, name="Commute", geometry=line, distance_m=1777)

        route = owner.saved_routes.get()
        self.assertEqual(route.geometry.geom_type, "LineString")
        self.assertEqual(route.geometry.srid, 4326)
        self.assertEqual(route.geometry.num_points, 3)
        self.assertTrue(route.geometry.equals_exact(line, tolerance=1e-9))


# Danger zones around hazards and the cycle lanes that pass through them
class DangerZoneAPITests(APITestCase):
    # One north-south lane, and two hazards about 33 m and 330 m east of it
    @classmethod
    def setUpTestData(cls):
        cls.lane = CycleLane.objects.create(name="Test lane", geometry=LineString(
            (LNG, LAT - 0.01), (LNG, LAT + 0.01), srid=4326))
        HazardReport.objects.create(hazard_type="pothole", location=Point(LNG + 0.0005, LAT, srid=4326))
        HazardReport.objects.create(hazard_type="obstruction", location=Point(LNG + 0.005, LAT, srid=4326))

    # Each hazard comes back as a polygon about 25 m in radius (checked by its area in ITM)
    def test_danger_zones_are_polygons_in_metres(self):
        response = self.client.get("/api/v1/hazards/danger_zones/")
        self.assertEqual(response.status_code, status.HTTP_200_OK)
        self.assertEqual(response.data["type"], "FeatureCollection")
        self.assertEqual(len(response.data["features"]), 2)

        geometry = response.data["features"][0]["geometry"]
        self.assertEqual(geometry["type"], "Polygon")
        zone = GEOSGeometry(json.dumps(geometry), srid=4326)
        zone.transform(2157)
        self.assertAlmostEqual(zone.area, math.pi * 25 ** 2, delta=math.pi * 25 ** 2 * 0.02)

    # The 33 m hazard's zone reaches the lane at 50 m but not at 25 m
    def test_at_risk_lanes_depend_on_buffer(self):
        response = self.client.get("/api/v1/lanes/at_risk/")
        self.assertEqual(response.data["features"], [])

        response = self.client.get("/api/v1/lanes/at_risk/", {"buffer": 50})
        ids = [f["id"] for f in response.data["features"]]
        self.assertEqual(ids, [self.lane.id])

    # Buffers of 0, over 200 or not a number give a 400 error with a message
    def test_buffer_must_be_in_range(self):
        for url in ("/api/v1/hazards/danger_zones/", "/api/v1/lanes/at_risk/"):
            for value in (0, 201, "wide"):
                response = self.client.get(url, {"buffer": value})
                self.assertEqual(response.status_code, status.HTTP_400_BAD_REQUEST)
                self.assertIn("error", response.data)


# Hazard counts per area
class AreaAPITests(APITestCase):
    # Two square areas side by side, with three hazards inside the first
    @classmethod
    def setUpTestData(cls):
        def square(x, y, size=0.01):
            return MultiPolygon(Polygon.from_bbox((x, y, x + size, y + size)), srid=4326)

        Area.objects.create(name="Busy", geometry=square(LNG, LAT))
        Area.objects.create(name="Quiet", geometry=square(LNG + 0.02, LAT))
        for offset in (0.002, 0.004, 0.006):
            HazardReport.objects.create(hazard_type="pothole",
                                        location=Point(LNG + offset, LAT + 0.005, srid=4326))

    # The busy area has 3 hazards, the quiet one 0, and the busy one is listed first
    def test_hazard_counts(self):
        response = self.client.get("/api/v1/areas/hazard_counts/")
        counts = {f["properties"]["name"]: f["properties"]["hazard_count"]
                  for f in response.data["features"]}
        self.assertEqual(counts, {"Busy": 3, "Quiet": 0})
        self.assertEqual(response.data["features"][0]["properties"]["name"], "Busy")

    # Only the part of a lane inside an area is counted: a lane crossing the whole
    # quiet area (0.01° wide, about 665 m) counts 665 m there and nothing in the busy area
    def test_lane_lengths(self):
        y = LAT + 0.005
        CycleLane.objects.create(name="Crossing", geometry=LineString(
            (LNG + 0.015, y), (LNG + 0.035, y), srid=4326))
        response = self.client.get("/api/v1/areas/lane_lengths/")
        lengths = {f["properties"]["name"]: f["properties"]["lane_length_km"]
                   for f in response.data["features"]}
        self.assertAlmostEqual(lengths["Quiet"], 0.665, delta=0.01)
        self.assertEqual(lengths["Busy"], 0)
        self.assertEqual(response.data["features"][0]["properties"]["name"], "Quiet")


# The map page and login page
class MapPageTests(APITestCase):
    # Logged out: the map loads, shows the login prompt and sets the CSRF cookie
    def test_map_page_renders(self):
        response = self.client.get("/")
        self.assertEqual(response.status_code, status.HTTP_200_OK)
        self.assertContains(response, 'id="map"')
        self.assertContains(response, 'id="map-config"')
        self.assertContains(response, "Log in to report")
        self.assertIn("csrftoken", response.cookies)

    # The login page has a username field
    def test_login_page_renders(self):
        response = self.client.get("/accounts/login/")
        self.assertEqual(response.status_code, status.HTTP_200_OK)
        self.assertContains(response, 'name="username"')

    # Logged in: the report button shows and the username is passed to the map scripts
    def test_report_button_when_logged_in(self):
        user = get_user_model().objects.create_user("carol", password="pw")
        self.client.force_login(user)
        response = self.client.get("/")
        self.assertContains(response, 'id="report-hazard"')
        self.assertContains(response, '"username": "carol"')

    # The route planner loads for everyone; saving and "My routes" only show when logged in
    def test_route_planner_panel(self):
        response = self.client.get("/")
        self.assertContains(response, 'id="route-mode-btn"')
        self.assertNotContains(response, 'id="route-save-form"')
        self.assertNotContains(response, 'id="saved-routes-list"')

        self.client.force_login(get_user_model().objects.create_user("dave", password="pw"))
        response = self.client.get("/")
        self.assertContains(response, 'id="route-save-form"')
        self.assertContains(response, 'id="saved-routes-list"')

    # Ride mode is on the map page for everyone, with its status line for screen readers
    def test_ride_mode_panel(self):
        response = self.client.get("/")
        self.assertContains(response, 'id="ride-mode-btn"')
        self.assertRegex(response.content.decode(), r'id="ride-status"[^>]*role="status"')
        self.assertContains(response, 'id="ride-toasts"')

    # The map scripts load as one ES module entry point, and the collected main.js imports
    # the hashed file names (the ones the service worker precaches), not the plain ones
    def test_map_scripts_load_as_modules(self):
        response = self.client.get("/")
        self.assertContains(response, f'<script type="module" src="{staticfiles_storage.url("js/main.js")}">')
        with staticfiles_storage.open(staticfiles_storage.stored_name("js/main.js")) as f:
            main = f.read().decode()
        for module in ["routes", "alerts", "layers", "offline-queue"]:
            hashed = staticfiles_storage.stored_name(f"js/{module}.js").split("/")[-1]
            self.assertIn(f'from "./{hashed}";', main)
        self.assertNotIn("./routes.js", main)

    # The offline queue's banner is on the page, and the service worker precaches the queue module
    def test_offline_queue_banner_and_precache(self):
        self.assertContains(self.client.get("/"), 'id="queue-banner"')
        with staticfiles_storage.open(staticfiles_storage.stored_name("js/sw.js")) as f:
            worker = f.read().decode()
        self.assertIn("'js/offline-queue.js'", worker)
        self.assertIn("'sync-hazards'", worker)

    # The offline banner says reports are queued, not that they need a connection
    def test_offline_banner_text(self):
        response = self.client.get("/")
        self.assertContains(response, "Hazard reports will be saved and sent")
        self.assertNotContains(response, "reporting hazards and planning routes need")

    # The offline page loads, links the manifest and is read-only (POST gives 405)
    def test_offline_page(self):
        response = self.client.get("/offline/")
        self.assertEqual(response.status_code, status.HTTP_200_OK)
        self.assertContains(response, "You're offline")
        self.assertContains(response, 'rel="manifest"')
        response = self.client.post("/offline/")
        self.assertEqual(response.status_code, status.HTTP_405_METHOD_NOT_ALLOWED)

    # Every page loads pwa.js and the local libraries, and the install button starts hidden
    def test_pages_load_pwa_script_and_local_libraries(self):
        response = self.client.get("/")
        self.assertContains(response, "js/pwa.")
        self.assertContains(response, 'id="install-app"')
        self.assertContains(response, 'd-none">Install app')
        self.assertContains(response, 'name="theme-color"')
        self.assertNotContains(response, "unpkg.com")
        self.assertNotContains(response, "cdn.jsdelivr.net")


# Data loader tests, using small sample files
class LoadDataCommandTests(APITestCase):

    # Temporary folder for the sample files
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmpdir.cleanup)

    def write_geojson(self, name, features):
        path = Path(self.tmpdir.name) / name
        path.write_text(json.dumps({"type": "FeatureCollection", "features": features}))
        return str(path)

    # Loads one small square area
    def load_area(self):
        x, y = LNG, LAT
        ring = [[x, y], [x + 0.01, y], [x + 0.01, y + 0.01], [x, y + 0.01], [x, y]]
        path = self.write_geojson("areas.geojson", [{
            "type": "Feature",
            "geometry": {"type": "Polygon", "coordinates": [ring]},
            "properties": {"Pllng_D": "Test Division", "Lcl_E_A": "Test LEA"},
        }])
        call_command("load_areas", path=path, stdout=StringIO())

    # Area is saved with the right fields
    def test_load_areas(self):
        self.load_area()
        area = Area.objects.get()
        self.assertEqual((area.name, area.code), ("Test Division", "Test LEA"))
        self.assertEqual(area.geometry.geom_type, "MultiPolygon")

    # Lanes are cut, split, filtered and not duplicated
    def test_load_lanes_clips_and_splits(self):
        self.load_area()
        y = LAT + 0.005
        path = self.write_geojson("lanes.geojson", [
            {"type": "Feature", "properties": {"BIKE": "BIKE_LANE", "DIR": "Forward"},
             "geometry": {"type": "LineString", "coordinates": [[LNG - 0.01, y], [LNG + 0.02, y]]}},
            {"type": "Feature", "properties": {"BIKE": "SEPARATE_TRAIL", "DIR": "Bi-Directional"},
             "geometry": {"type": "MultiLineString", "coordinates": [
                 [[LNG + 0.001, LAT + 0.001], [LNG + 0.002, LAT + 0.001]],
                 [[LNG + 0.003, LAT + 0.002], [LNG + 0.004, LAT + 0.002]]]}},
            {"type": "Feature", "properties": {"BIKE": "SHARED_ROAD", "DIR": "Forward"},
             "geometry": {"type": "LineString", "coordinates": [[LNG + 1, LAT], [LNG + 1.01, LAT]]}},
        ])
        call_command("load_lanes", path=path, stdout=StringIO())

        self.assertEqual(CycleLane.objects.count(), 3)
        painted = CycleLane.objects.get(lane_type="painted")
        self.assertEqual(painted.name, "Bike lane (forward)")
        self.assertAlmostEqual(painted.geometry.extent[0], LNG, places=6)
        self.assertAlmostEqual(painted.geometry.extent[2], LNG + 0.01, places=6)
        self.assertEqual(CycleLane.objects.filter(lane_type="segregated").count(), 2)

        call_command("load_lanes", path=path, stdout=StringIO())
        self.assertEqual(CycleLane.objects.count(), 3)

    # Lanes need areas loaded first
    def test_load_lanes_needs_areas(self):
        path = self.write_geojson("lanes.geojson", [])
        with self.assertRaises(CommandError):
            call_command("load_lanes", path=path, stdout=StringIO())

    # Stations load, and re-running updates them
    def test_load_stations(self):
        def station(station_id, installed=True, bikes=3):
            return {
                "type": "Feature",
                "geometry": {"type": "Point", "coordinates": [LNG, LAT]},
                "properties": {
                    "station_id": station_id, "name": "CLARENDON ROW", "capacity": 31,
                    "num_bikes_available": bikes, "num_docks_available": 28,
                    "is_installed": installed, "last_reported": 1793365769,
                },
            }

        path = self.write_geojson("stations.geojson", [station("1"), station("2", installed=False)])
        call_command("load_stations", path=path, stdout=StringIO())
        loaded = BikeStation.objects.get()
        self.assertEqual((loaded.station_id, loaded.name, loaded.available_bikes), ("1", "Clarendon Row", 3))
        self.assertIsNotNone(loaded.last_updated)

        path = self.write_geojson("stations.geojson", [station("1", bikes=9)])
        call_command("load_stations", path=path, stdout=StringIO())
        self.assertEqual(BikeStation.objects.get().available_bikes, 9)


# Demo account and sample hazards
@mock.patch.dict(os.environ, {"DEMO_USER_PASSWORD": "demo-pass"})
class DemoDataCommandTests(APITestCase):
    # Demo user is a normal account with the password from .env, and is not duplicated
    def test_create_demo_user(self):
        call_command("create_demo_user", stdout=StringIO())
        call_command("create_demo_user", stdout=StringIO())
        demo = get_user_model().objects.get(username="demo")
        self.assertTrue(demo.check_password("demo-pass"))
        self.assertFalse(demo.is_staff or demo.is_superuser)

    # No password set means no demo user
    def test_create_demo_user_needs_password(self):
        with mock.patch.dict(os.environ, {"DEMO_USER_PASSWORD": ""}):
            with self.assertRaises(CommandError):
                call_command("create_demo_user", stdout=StringIO())

    # Every sample hazard loads once, reported by the demo user
    def test_load_sample_hazards(self):
        call_command("create_demo_user", stdout=StringIO())
        call_command("load_sample_hazards", stdout=StringIO())
        call_command("load_sample_hazards", stdout=StringIO())

        sample_file = Path(__file__).resolve().parent.parent / "data" / "sample_hazards.geojson"
        expected = len(json.loads(sample_file.read_text())["features"])
        self.assertEqual(HazardReport.objects.count(), expected)
        self.assertEqual(HazardReport.objects.exclude(reported_by__username="demo").count(), 0)

    # Sample hazards need the demo user first
    def test_load_sample_hazards_needs_demo_user(self):
        with self.assertRaises(CommandError):
            call_command("load_sample_hazards", stdout=StringIO())


# Two routes from the test location to about 670 m east, as OSRM would send them.
# The direct route runs straight along the test latitude; the detour goes about 330 m north and back.
EAST = LNG + 0.01
NORTH = LAT + 0.003
DIRECT_COORDS = [[LNG, LAT], [EAST, LAT]]
DETOUR_COORDS = [[LNG, LAT], [LNG, NORTH], [EAST, NORTH], [EAST, LAT]]
OSRM_RESPONSE = {
    "code": "Ok",
    "routes": [
        {"geometry": {"type": "LineString", "coordinates": DIRECT_COORDS}, "distance": 666, "duration": 150},
        {"geometry": {"type": "LineString", "coordinates": DETOUR_COORDS}, "distance": 1333, "duration": 300},
    ],
}


# A fake requests.get response with the given JSON body (Lab 7 §6.3)
def fake_response(payload):
    response = mock.MagicMock()
    response.json.return_value = payload
    response.raise_for_status.return_value = None
    return response


# The safety score for a single route (routing.score_route)
class ScoreRouteTests(APITestCase):
    @classmethod
    def setUpTestData(cls):
        cls.route = LineString(DIRECT_COORDS, srid=4326)

    # No lanes and no hazards: 0% lane share, score 0
    def test_no_lanes_scores_zero(self):
        self.assertEqual(score_route(self.route), {"score": 0.0, "hazard_count": 0, "lane_share": 0.0})

    # A lane along the whole route gives 100% lane share; a pothole on it costs 10 points
    def test_lane_share_and_hazard_penalty(self):
        CycleLane.objects.create(geometry=LineString(DIRECT_COORDS, srid=4326))
        HazardReport.objects.create(hazard_type="pothole", location=Point(LNG + 0.005, LAT, srid=4326))
        result = score_route(self.route)
        self.assertAlmostEqual(result["lane_share"], 1.0, places=3)
        self.assertAlmostEqual(result["score"], 90, places=1)
        self.assertEqual(result["hazard_count"], 1)

    # A lane 10 m away still counts (inside the 15 m buffer); one 30 m away doesn't
    def test_lane_buffer_is_15_metres(self):
        CycleLane.objects.create(geometry=LineString([[LNG, LAT + 10 / 111_000], [EAST, LAT + 10 / 111_000]], srid=4326))
        self.assertGreater(score_route(self.route)["lane_share"], 0.99)
        CycleLane.objects.all().update(geometry=LineString([[LNG, LAT + 30 / 111_000], [EAST, LAT + 30 / 111_000]], srid=4326))
        self.assertEqual(score_route(self.route)["lane_share"], 0.0)

    # A dangerous junction counts twice; a hazard 40 m from the route doesn't count
    def test_junction_weight_and_hazard_distance(self):
        CycleLane.objects.create(geometry=LineString(DIRECT_COORDS, srid=4326))
        HazardReport.objects.create(hazard_type="dangerous_junction",
                                    location=Point(LNG + 0.005, LAT + 25 / 111_000, srid=4326))
        HazardReport.objects.create(hazard_type="pothole",
                                    location=Point(LNG + 0.005, LAT + 40 / 111_000, srid=4326))
        result = score_route(self.route)
        self.assertEqual(result["hazard_count"], 1)
        self.assertAlmostEqual(result["score"], 80, places=1)


# POST /api/v1/routes/score/, with requests.get replaced so no network is used
@mock.patch("cycles.routing.requests.get")
class ScoreRoutesAPITests(APITestCase):
    url = "/api/v1/routes/score/"
    body = {"from": [LNG, LAT], "to": [EAST, LAT]}

    @classmethod
    def setUpTestData(cls):
        # Lanes along both routes; two hazards on the direct route only
        CycleLane.objects.create(geometry=LineString(DIRECT_COORDS, srid=4326))
        CycleLane.objects.create(geometry=LineString(DETOUR_COORDS, srid=4326))
        HazardReport.objects.create(hazard_type="pothole", location=Point(LNG + 0.003, LAT, srid=4326))
        HazardReport.objects.create(hazard_type="dangerous_junction", location=Point(LNG + 0.006, LAT, srid=4326))

    # Routes and throttle counts are cached, so each test starts with an empty cache
    def setUp(self):
        cache.clear()

    # The detour avoids the hazards, so it ranks first even though it is longer
    def test_route_past_hazards_ranks_lower(self, mock_get):
        mock_get.return_value = fake_response(OSRM_RESPONSE)
        response = self.client.post(self.url, self.body, format="json")
        self.assertEqual(response.status_code, status.HTTP_200_OK)
        self.assertEqual(response.data["type"], "FeatureCollection")

        detour, direct = [f["properties"] for f in response.data["features"]]
        self.assertEqual((detour["rank"], detour["distance_m"]), (1, 1333))
        self.assertEqual((direct["rank"], direct["hazard_count"]), (2, 2))
        self.assertAlmostEqual(detour["score"], 100, delta=0.5)
        self.assertAlmostEqual(direct["score"], 70, delta=0.5)  # 100 - 10 - 10 x 2
        self.assertEqual(response.data["features"][0]["geometry"]["coordinates"], DETOUR_COORDS)

    # The same request within 10 minutes uses the cache, not the routing server
    def test_routes_are_cached(self, mock_get):
        mock_get.return_value = fake_response(OSRM_RESPONSE)
        self.client.post(self.url, self.body, format="json")
        self.client.post(self.url, self.body, format="json")
        self.assertEqual(mock_get.call_count, 1)
        self.assertEqual(mock_get.call_args.kwargs["timeout"], 5)

    # Missing, non-numeric and out-of-Dublin points give 400 without calling the routing server
    def test_invalid_points(self, mock_get):
        cork = [-8.4756, 51.8985]
        for body in [{"from": [LNG, LAT]}, {"from": ["a", LAT], "to": [EAST, LAT]},
                     {"from": [LNG], "to": [EAST, LAT]}, {"from": [LNG, LAT], "to": cork}]:
            response = self.client.post(self.url, body, format="json")
            self.assertEqual(response.status_code, status.HTTP_400_BAD_REQUEST, body)
            self.assertIn("error", response.data)
        mock_get.assert_not_called()

    # A timeout, an HTTP error or no route found gives 503 with our own message
    def test_routing_unavailable(self, mock_get):
        http_error = fake_response({})
        http_error.raise_for_status.side_effect = requests.HTTPError("500 secret detail")
        cases = [
            {"side_effect": requests.Timeout("timed out")},
            {"return_value": http_error},
            {"return_value": fake_response({"code": "NoRoute", "routes": []})},
        ]
        for case in cases:
            mock_get.reset_mock(side_effect=True, return_value=True)
            mock_get.configure_mock(**case)
            response = self.client.post(self.url, self.body, format="json")
            self.assertEqual(response.status_code, status.HTTP_503_SERVICE_UNAVAILABLE, case)
            self.assertNotIn("secret", response.data["error"]["message"])

    # Too many requests in a minute gives 429
    def test_throttled(self, mock_get):
        mock_get.return_value = fake_response(OSRM_RESPONSE)
        with mock.patch.object(RouteScoreThrottle, "THROTTLE_RATES", {"route_score": "2/min"}):
            codes = [self.client.post(self.url, self.body, format="json").status_code for _ in range(3)]
        self.assertEqual(codes, [200, 200, 429])


# /api/v1/saved-routes/: each user can only see and delete their own routes
class SavedRouteAPITests(APITestCase):
    url = "/api/v1/saved-routes/"

    @classmethod
    def setUpTestData(cls):
        User = get_user_model()
        cls.alice = User.objects.create_user("alice", password="pw")
        cls.bob = User.objects.create_user("bob", password="pw")
        cls.alice_route = SavedRoute.objects.create(owner=cls.alice, name="Commute",
                                                    geometry=LineString(DIRECT_COORDS, srid=4326))

    def _payload(self):
        return {
            "type": "Feature",
            "geometry": {"type": "LineString", "coordinates": DIRECT_COORDS},
            # A faked score is ignored; the server works it out
            "properties": {"name": "To college", "safety_score": 100},
        }

    # Logged-out users can't list or save routes
    def test_anonymous_denied(self):
        self.assertEqual(self.client.get(self.url).status_code, status.HTTP_403_FORBIDDEN)
        response = self.client.post(self.url, self._payload(), format="json")
        self.assertEqual(response.status_code, status.HTTP_403_FORBIDDEN)

    # Saving records the owner and the server's own score and length
    def test_create_sets_owner_and_score(self):
        self.client.force_authenticate(self.bob)
        response = self.client.post(self.url, self._payload(), format="json")
        self.assertEqual(response.status_code, status.HTTP_201_CREATED)
        route = SavedRoute.objects.get(pk=response.data["id"])
        self.assertEqual(route.owner, self.bob)
        self.assertEqual(route.safety_score, 0.0)  # no lanes in the test data
        self.assertAlmostEqual(route.distance_m, 666, delta=5)

    # Bob doesn't see Alice's route and can't delete it; Alice can
    def test_only_owner_can_see_and_delete(self):
        self.client.force_authenticate(self.bob)
        self.assertEqual(self.client.get(self.url).data["features"], [])
        response = self.client.delete(f"{self.url}{self.alice_route.id}/")
        self.assertEqual(response.status_code, status.HTTP_404_NOT_FOUND)
        self.assertTrue(SavedRoute.objects.filter(pk=self.alice_route.id).exists())

        self.client.force_authenticate(self.alice)
        self.assertEqual(len(self.client.get(self.url).data["features"]), 1)
        response = self.client.delete(f"{self.url}{self.alice_route.id}/")
        self.assertEqual(response.status_code, status.HTTP_204_NO_CONTENT)

    # Saved routes can't be edited
    def test_no_updates(self):
        self.client.force_authenticate(self.alice)
        response = self.client.patch(f"{self.url}{self.alice_route.id}/", {"name": "x"}, format="json")
        self.assertEqual(response.status_code, status.HTTP_405_METHOD_NOT_ALLOWED)


# Every API error has the shape {"error": {"code", "message", "details"}}
class APIErrorFormatTests(APITestCase):
    def assertError(self, response, status_code, code):
        self.assertEqual(response.status_code, status_code)
        self.assertEqual(set(response.data["error"]), {"code", "message", "details"})
        self.assertEqual(response.data["error"]["code"], code)
        self.assertTrue(response.data["error"]["message"])

    # Bad query parameters (our own checks) and bad fields (serializer validation)
    def test_validation_errors(self):
        response = self.client.get("/api/v1/hazards/nearby/", {"lat": "x", "lng": LNG})
        self.assertError(response, status.HTTP_400_BAD_REQUEST, "invalid")
        self.assertEqual(response.data["error"]["message"], "Provide numeric lat and lng values.")

        self.client.force_authenticate(get_user_model().objects.create_user("erin", password="pw"))
        body = {"type": "Feature", "geometry": {"type": "Point", "coordinates": [LNG, LAT]},
                "properties": {"hazard_type": "lava"}}
        response = self.client.post("/api/v1/hazards/", body, format="json")
        self.assertError(response, status.HTTP_400_BAD_REQUEST, "invalid")
        self.assertIn("hazard_type", response.data["error"]["details"])

    def test_auth_permission_not_found_and_method_errors(self):
        self.assertError(self.client.post("/api/v1/hazards/", {}, format="json"),
                         status.HTTP_403_FORBIDDEN, "not_authenticated")
        self.assertError(self.client.get("/api/v1/hazards/999999/"), status.HTTP_404_NOT_FOUND, "not_found")
        # Permissions are checked before the method, so log in to see the 405
        self.client.force_authenticate(get_user_model().objects.create_user("finn", password="pw"))
        self.assertError(self.client.put("/api/v1/stations/", {}, format="json"),
                         status.HTTP_405_METHOD_NOT_ALLOWED, "method_not_allowed")

    # A bug in a view is logged with its traceback, and the client gets a plain 500
    def test_unexpected_error_is_logged_and_hidden(self):
        with mock.patch("cycles.views.BikeStationViewSet.list", side_effect=RuntimeError("secret internals")):
            with self.assertLogs("cycles.exceptions", level="ERROR") as logs:
                response = self.client.get("/api/v1/stations/")
        self.assertError(response, status.HTTP_500_INTERNAL_SERVER_ERROR, "server_error")
        self.assertNotIn("secret", json.dumps(response.data))
        self.assertIn("secret internals", "\n".join(logs.output))


# Route scoring errors (throttled, routing server down) use the same format
@mock.patch("cycles.routing.requests.get")
class RouteScoreErrorFormatTests(APITestCase):
    url = "/api/v1/routes/score/"
    body = {"from": [LNG, LAT], "to": [EAST, LAT]}

    def setUp(self):
        cache.clear()

    def test_throttled_and_unavailable(self, mock_get):
        mock_get.side_effect = requests.Timeout("timed out")
        response = self.client.post(self.url, self.body, format="json")
        self.assertEqual(response.status_code, status.HTTP_503_SERVICE_UNAVAILABLE)
        self.assertEqual(response.data["error"]["code"], "service_unavailable")

        with mock.patch.object(RouteScoreThrottle, "THROTTLE_RATES", {"route_score": "1/min"}):
            self.client.post(self.url, self.body, format="json")
            response = self.client.post(self.url, self.body, format="json")
        self.assertEqual(response.status_code, status.HTTP_429_TOO_MANY_REQUESTS)
        self.assertEqual(response.data["error"]["code"], "throttled")
        self.assertGreater(response.data["error"]["details"]["wait_seconds"], 0)


# The API lives under /api/v1/; old /api/ links redirect there, and the docs load
class APIVersionTests(APITestCase):
    # GET keeps its query string; 308 means POST is repeated as POST, not turned into a GET
    def test_old_urls_redirect(self):
        response = self.client.get("/api/hazards/nearby/?lat=53.3&lng=-6.2")
        self.assertEqual(response.status_code, status.HTTP_308_PERMANENT_REDIRECT)
        self.assertEqual(response["Location"], "/api/v1/hazards/nearby/?lat=53.3&lng=-6.2")

        response = self.client.post("/api/routes/score/", {}, format="json")
        self.assertEqual(response.status_code, status.HTTP_308_PERMANENT_REDIRECT)
        self.assertEqual(response["Location"], "/api/v1/routes/score/")

        self.assertEqual(self.client.get("/api/")["Location"], "/api/v1/")

    # Following the redirect gives the same data as the new URL
    def test_redirect_reaches_endpoint(self):
        response = self.client.get("/api/stations/", follow=True)
        self.assertEqual(response.status_code, status.HTTP_200_OK)
        self.assertEqual(response.data["type"], "FeatureCollection")

    # The OpenAPI schema lists the versioned endpoints, and Swagger UI loads
    def test_schema_and_docs(self):
        response = self.client.get("/api/v1/schema/", {"format": "json"})
        self.assertEqual(response.status_code, status.HTTP_200_OK)
        paths = json.loads(response.content)["paths"]
        for path in ("/api/v1/hazards/nearby/", "/api/v1/routes/score/", "/api/v1/lanes/at_risk/"):
            self.assertIn(path, paths)
        parameters = {p["name"] for p in paths["/api/v1/hazards/nearby/"]["get"]["parameters"]}
        self.assertTrue({"lat", "lng", "distance"} <= parameters)

        response = self.client.get("/api/v1/docs/")
        self.assertEqual(response.status_code, status.HTTP_200_OK)
        self.assertContains(response, "swagger")


class HealthCheckTests(APITestCase):
    def test_ready_when_database_works(self):
        response = self.client.get("/health/ready/")
        self.assertEqual(response.status_code, status.HTTP_200_OK)
        self.assertEqual(response.json(), {"status": "ready"})

    def test_not_ready_when_database_fails(self):
        with mock.patch("cycles.health.connection.cursor", side_effect=DatabaseError):
            response = self.client.get("/health/ready/")
        self.assertEqual(response.status_code, status.HTTP_503_SERVICE_UNAVAILABLE)

    def test_post_not_allowed(self):
        self.assertEqual(self.client.post("/health/ready/").status_code, status.HTTP_405_METHOD_NOT_ALLOWED)
