-- Cycle Safe: spatial queries to run in pgAdmin (Tools > Query Tool on the cyclesafe database).
-- Highlight one query and press F5 to run it. All distances use Portobello Bridge
-- (longitude -6.2652, latitude 53.3306) as the search point.


-- 1. PostGIS version, and the points, lines and polygons stored in each table
-- Expected: 113 stations (POINT), 12 hazards (POINT), 1425 lanes (LINESTRING), 162 areas (MULTIPOLYGON)
SELECT postgis_version();

SELECT 'stations' AS layer, COUNT(*) AS rows, MIN(GeometryType(location)) AS geometry_type FROM cycles_bikestation
UNION ALL SELECT 'hazards', COUNT(*), MIN(GeometryType(location)) FROM cycles_hazardreport
UNION ALL SELECT 'lanes',   COUNT(*), MIN(GeometryType(geometry)) FROM cycles_cyclelane
UNION ALL SELECT 'areas',   COUNT(*), MIN(GeometryType(geometry)) FROM cycles_area;


-- 2. Spatial (GiST) indexes on every geometry column
-- Expected: 4 rows, one per table
SELECT tablename, indexname
FROM pg_indexes
WHERE schemaname = 'public' AND indexdef ILIKE '%gist%';


-- 3. Nearest 5 bike stations (KNN)
-- The <-> operator uses the index to pick 10 candidates quickly, but it measures in degrees,
-- so the candidates are re-sorted by real distance in metres.
-- Expected: Lennox Street 88 m, Portobello Road 197 m, Charlemont Place 345 m,
--           Grantham Street 393 m, Hatch Street 484 m
SELECT name, available_bikes, distance_m FROM (
    SELECT name, available_bikes,
           ROUND(ST_DistanceSphere(location, ST_SetSRID(ST_MakePoint(-6.2652, 53.3306), 4326))) AS distance_m
    FROM cycles_bikestation
    ORDER BY location <-> ST_SetSRID(ST_MakePoint(-6.2652, 53.3306), 4326)
    LIMIT 10
) AS candidates
ORDER BY distance_m
LIMIT 5;


-- 4. Hazards within a radius
-- Expected at 500 m: 2 rows (0.0 m pothole, 232.5 m wheelie bins)
-- Change 500 to 1100 for 3 rows, 1200 for 4, 1500 for 5
SELECT hazard_type, description,
       ROUND(ST_DistanceSphere(location, ST_SetSRID(ST_MakePoint(-6.2652, 53.3306), 4326))::numeric, 1) AS distance_m
FROM cycles_hazardreport
WHERE ST_DistanceSphere(location, ST_SetSRID(ST_MakePoint(-6.2652, 53.3306), 4326)) <= 500
ORDER BY distance_m;


-- 5. Hazards within 50 m of a cycle lane
-- Casting to geography makes the 50 mean metres.
-- Expected: 6 rows
SELECT h.hazard_type, h.description
FROM cycles_hazardreport h
WHERE EXISTS (
    SELECT 1 FROM cycles_cyclelane l
    WHERE ST_DWithin(h.location::geography, l.geometry::geography, 50)
);


-- 6. Hazards inside each area (the numbers behind the map colours)
-- Expected: St Kevin's 2, then several areas with 1
SELECT a.name, COUNT(h.id) AS hazards
FROM cycles_area a
LEFT JOIN cycles_hazardreport h ON ST_Within(h.location, a.geometry)
GROUP BY a.name
ORDER BY hazards DESC
LIMIT 10;


-- 7. Kilometres of cycle lane inside each area
-- Each lane is cut to the area boundary before it is measured.
-- Expected: Phoenix Park 24.01, Rathmines East B 7.34, St Kevin's 6.35, Cabra East A 5.70, South Dock 5.16
SELECT a.name,
       ROUND((SUM(ST_Length(ST_Intersection(l.geometry, a.geometry)::geography)) / 1000)::numeric, 2) AS lane_km
FROM cycles_area a
JOIN cycles_cyclelane l ON ST_Intersects(l.geometry, a.geometry)
GROUP BY a.name
ORDER BY lane_km DESC
LIMIT 10;


-- 8. Latest hazard reports (run before and after reporting, editing or deleting one on the map)
SELECT id, hazard_type, description, ST_AsText(location) AS location, created_at, updated_at
FROM cycles_hazardreport
ORDER BY created_at DESC
LIMIT 3;


-- 9. Area shapes for pgAdmin's Geometry Viewer (click the eye icon on the geometry column)
SELECT name, geometry
FROM cycles_area;


-- 10. Query plan for the nearest-station search, to see whether the spatial index is used
-- With only ~100 stations PostgreSQL may choose a plain scan, which is normal for a small table.
EXPLAIN ANALYZE
SELECT name
FROM cycles_bikestation
ORDER BY location <-> ST_SetSRID(ST_MakePoint(-6.2652, 53.3306), 4326)
LIMIT 5;


-- ---------------------------------------------------------------------------
-- Query plans for the app's own spatial queries (results saved in docs/query_plans.md)
-- The degree values below are metres / 65,000 (METRES_PER_DEGREE in cycles/models.py),
-- the same numbers Django sends.
-- ---------------------------------------------------------------------------


-- 11. Hazards within 50 m of a cycle lane, as near_lanes() sends it
-- ST_DWithin in degrees lets the planner use lane_geometry_gist to find a few candidate
-- lanes per hazard; ST_DistanceSphere then checks the real 50 m.
-- Expected: an Index Scan using lane_geometry_gist inside the EXISTS
EXPLAIN ANALYZE
SELECT h.id
FROM cycles_hazardreport h
WHERE EXISTS (
    SELECT 1 FROM cycles_cyclelane l
    WHERE ST_DWithin(l.geometry, h.location, 50 / 65000.0)
      AND ST_DistanceSphere(l.geometry, h.location) <= 50
    LIMIT 1
);


-- 12. Hazards within 500 m of Portobello Bridge, as within_distance() sends it
-- The hazard table is tiny (about 20 rows in one 8 kB page), so you might expect a Seq Scan:
-- reading one page is cheaper than opening an index. PostgreSQL still picks the index here,
-- because PostGIS gives ST_DWithin a cost of 5000 per call. Running it on every row looks
-- more expensive (est. 464) than letting the index rule rows out first (est. 46).
-- A query without ST_DWithin (e.g. query 4) has nothing the index can use, so it always seq-scans.
-- Expected: Index Scan using hazard_location_gist, 3 rows
EXPLAIN ANALYZE
SELECT id, ST_DistanceSphere(location, ST_SetSRID(ST_MakePoint(-6.2652, 53.3306), 4326)) AS distance_m
FROM cycles_hazardreport
WHERE ST_DWithin(location, ST_SetSRID(ST_MakePoint(-6.2652, 53.3306), 4326), 500 / 65000.0)
  AND ST_DistanceSphere(location, ST_SetSRID(ST_MakePoint(-6.2652, 53.3306), 4326)) <= 500
ORDER BY distance_m;


-- 13. The same query with sequential scans switched off
-- enable_seqscan = off doesn't forbid a Seq Scan, it just makes it look very expensive, so
-- the planner uses an index if one fits. On a table this small it's the usual way to check
-- that the index *can* be used. Only for testing: RESET afterwards.
-- Expected: the same Index Scan as query 12 (the planner had already chosen it)
SET enable_seqscan = off;

EXPLAIN ANALYZE
SELECT id, ST_DistanceSphere(location, ST_SetSRID(ST_MakePoint(-6.2652, 53.3306), 4326)) AS distance_m
FROM cycles_hazardreport
WHERE ST_DWithin(location, ST_SetSRID(ST_MakePoint(-6.2652, 53.3306), 4326), 500 / 65000.0)
  AND ST_DistanceSphere(location, ST_SetSRID(ST_MakePoint(-6.2652, 53.3306), 4326)) <= 500
ORDER BY distance_m;

RESET enable_seqscan;

-- 13b. The other way round: index scans switched off, to see the Seq Scan the planner turned down
-- Expected: Seq Scan with cost about 464, ten times the index plan's 46
SET enable_indexscan = off;
SET enable_bitmapscan = off;

EXPLAIN ANALYZE
SELECT id, ST_DistanceSphere(location, ST_SetSRID(ST_MakePoint(-6.2652, 53.3306), 4326)) AS distance_m
FROM cycles_hazardreport
WHERE ST_DWithin(location, ST_SetSRID(ST_MakePoint(-6.2652, 53.3306), 4326), 500 / 65000.0)
  AND ST_DistanceSphere(location, ST_SetSRID(ST_MakePoint(-6.2652, 53.3306), 4326)) <= 500
ORDER BY distance_m;

RESET enable_indexscan;
RESET enable_bitmapscan;


-- 14. Danger zones: a 25 m circle around each hazard, as with_danger_zone(25) sends it
-- The point is moved into ITM (2157, metres), buffered by 25 m, then moved back to 4326.
-- Expected zone_m2: 1951. A true circle is pi x 25 x 25 = 1963 m², but ST_Buffer draws a
-- 32-sided polygon (8 segments per quarter), which is 0.6% smaller.
SELECT id, hazard_type,
       GeometryType(ST_Transform(ST_Buffer(ST_Transform(location, 2157), 25), 4326)) AS zone_type,
       ROUND(ST_Area(ST_Buffer(ST_Transform(location, 2157), 25))::numeric) AS zone_m2
FROM cycles_hazardreport
ORDER BY created_at DESC
LIMIT 5;

EXPLAIN ANALYZE
SELECT id, ST_Transform(ST_Buffer(ST_Transform(location, 2157), 25), 4326) AS zone
FROM cycles_hazardreport
ORDER BY created_at DESC;


-- 15. At-risk lanes: lanes that pass through any hazard's 25 m zone, as at_risk(25) sends it
-- ST_DWithin (25 m in degrees) uses hazard_location_gist to find nearby hazards; only those
-- get buffered and tested with ST_Intersects.
-- Expected: 2 rows, an Index Scan using hazard_location_gist inside the EXISTS
SELECT l.id, l.name, l.lane_type
FROM cycles_cyclelane l
WHERE EXISTS (
    SELECT 1 FROM cycles_hazardreport h
    WHERE ST_DWithin(h.location, l.geometry, 25 / 65000.0)
      AND ST_Intersects(ST_Transform(ST_Buffer(ST_Transform(h.location, 2157), 25), 4326), l.geometry)
);

EXPLAIN ANALYZE
SELECT l.id
FROM cycles_cyclelane l
WHERE EXISTS (
    SELECT 1 FROM cycles_hazardreport h
    WHERE ST_DWithin(h.location, l.geometry, 25 / 65000.0)
      AND ST_Intersects(ST_Transform(ST_Buffer(ST_Transform(h.location, 2157), 25), 4326), l.geometry)
);
