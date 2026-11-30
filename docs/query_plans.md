# Query plans

`EXPLAIN ANALYZE` output for the app's spatial queries, run with `psql` in the `db` container
(PostgreSQL 16, PostGIS 3.4) on the loaded data: 20 hazards, 1,425 lanes. The SQL is queries
11–15 in [`demo_queries.sql`](demo_queries.sql), written the same way Django writes it (see
`cycles/models.py`). The search point is Portobello Bridge (-6.2652, 53.3306).

Run it yourself:
```bash
docker compose exec db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
```

**Timing note:** the first query in a new connection that uses `geography` takes about 48 ms
extra while PostGIS sets up its distance code. Running query 11 twice in one session took
48.7 ms, then 0.375 ms. The timings below come from a warm session.

---

## 11. Hazards near lanes: `near_lanes(50)`

```
 Nested Loop Semi Join  (cost=0.27..556.67 rows=1 width=8) (actual time=0.075..0.367 rows=6 loops=1)
   ->  Seq Scan on cycles_hazardreport h  (cost=0.00..1.18 rows=18 width=40) (actual time=0.005..0.006 rows=20 loops=1)
   ->  Index Scan using lane_geometry_gist on cycles_cyclelane l  (cost=0.27..30.85 rows=1 width=137) (actual time=0.017..0.017 rows=0 loops=20)
         Index Cond: (geometry && st_expand(h.location, '0.0007692307692307692'::double precision))
         Filter: (st_dwithin(geometry, h.location, '0.0007692307692307692'::double precision) AND (st_distance(geography(geometry), geography(h.location), false) <= '50'::double precision))
         Rows Removed by Filter: 2
 Planning Time: 0.222 ms
 Execution Time: 0.386 ms
```

For each of the 20 hazards, `ST_DWithin` becomes an `&&` bounding-box check on
`lane_geometry_gist`, so only about two candidate lanes per hazard reach the exact 50 m check
(`Rows Removed by Filter: 2`). The other ~1,423 lanes are never measured. Without the prefilter the
plan compared every hazard with every lane (about 325 ms, see `NOTES.md`).

## 12. Hazards within 500 m: `within_distance(point, 500)`

```
 Sort  (cost=45.79..45.80 rows=1 width=16) (actual time=0.616..0.617 rows=3 loops=1)
   Sort Key: (st_distance(geography(location), '0101000020E6100000C898BB96900F19C05F07CE1951AA4A40'::geography, false))
   Sort Method: quicksort  Memory: 25kB
   ->  Index Scan using hazard_location_gist on cycles_hazardreport  (cost=0.26..45.78 rows=1 width=16) (actual time=0.037..0.043 rows=3 loops=1)
         Index Cond: (location && st_expand('0101000020E6100000C898BB96900F19C05F07CE1951AA4A40'::geometry, '0.007692307692307693'::double precision))
         Filter: (st_dwithin(location, '0101000020E6100000C898BB96900F19C05F07CE1951AA4A40'::geometry, '0.007692307692307693'::double precision) AND (st_distance(geography(location), '0101000020E6100000C898BB96900F19C05F07CE1951AA4A40'::geography, false) <= '500'::double precision))
         Rows Removed by Filter: 2
 Planning Time: 0.682 ms
 Execution Time: 0.697 ms
```

The table fits in one 8 kB page, but the planner still uses `hazard_location_gist`. PostGIS gives
`ST_DWithin` a cost of 5000 per call, so running it on every row is estimated to cost more than an
index lookup that rules most rows out first. The box finds 5 candidates, and the exact metre check
keeps 3.

## 13. Same query with `SET enable_seqscan = off`

```
 Sort  (cost=45.79..45.80 rows=1 width=16) (actual time=0.019..0.019 rows=3 loops=1)
   Sort Key: (st_distance(geography(location), '0101000020E6100000C898BB96900F19C05F07CE1951AA4A40'::geography, false))
   Sort Method: quicksort  Memory: 25kB
   ->  Index Scan using hazard_location_gist on cycles_hazardreport  (cost=0.26..45.78 rows=1 width=16) (actual time=0.012..0.016 rows=3 loops=1)
         Index Cond: (location && st_expand('0101000020E6100000C898BB96900F19C05F07CE1951AA4A40'::geometry, '0.007692307692307693'::double precision))
         Filter: (st_dwithin(location, '0101000020E6100000C898BB96900F19C05F07CE1951AA4A40'::geometry, '0.007692307692307693'::double precision) AND (st_distance(geography(location), '0101000020E6100000C898BB96900F19C05F07CE1951AA4A40'::geography, false) <= '500'::double precision))
         Rows Removed by Filter: 2
 Planning Time: 0.098 ms
 Execution Time: 0.030 ms
```

Same plan and cost as query 12, because the planner had already chosen the index. Switching off
seq scans is the usual way to check that a small table's index *can* be used. Here it shows the
choice in query 12 was made on cost, not forced.

### 13b. Index scans off (`enable_indexscan` and `enable_bitmapscan` off)

```
 Sort  (cost=463.78..463.79 rows=1 width=16) (actual time=0.019..0.020 rows=3 loops=1)
   Sort Key: (st_distance(geography(location), '0101000020E6100000C898BB96900F19C05F07CE1951AA4A40'::geography, false))
   Sort Method: quicksort  Memory: 25kB
   ->  Seq Scan on cycles_hazardreport  (cost=0.00..463.77 rows=1 width=16) (actual time=0.010..0.017 rows=3 loops=1)
         Filter: (st_dwithin(location, '0101000020E6100000C898BB96900F19C05F07CE1951AA4A40'::geometry, '0.007692307692307693'::double precision) AND (st_distance(geography(location), '0101000020E6100000C898BB96900F19C05F07CE1951AA4A40'::geography, false) <= '500'::double precision))
         Rows Removed by Filter: 17
 Planning Time: 0.075 ms
 Execution Time: 0.027 ms
```

This is the Seq Scan the planner turned down: estimated cost 464 against 46 for the index. With 20
rows both plans actually take about 0.03 ms. The index matters as the hazard table grows, because
the seq scan's cost rises with every row and the index scan's barely changes.

## 14. Danger zones: `with_danger_zone(25)`

```
 id |   hazard_type   | zone_type | zone_m2
 27 | pothole         | POLYGON   |    1951
 26 | pothole         | POLYGON   |    1951
 ...

 Sort  (cost=676.56..676.60 rows=18 width=48) (actual time=0.688..0.690 rows=20 loops=1)
   Sort Key: created_at DESC
   Sort Method: quicksort  Memory: 36kB
   ->  Seq Scan on cycles_hazardreport  (cost=0.00..676.18 rows=18 width=48) (actual time=0.034..0.390 rows=20 loops=1)
 Planning Time: 0.045 ms
 Execution Time: 0.702 ms
```

This query has no `WHERE`, so it must read every hazard, and a Seq Scan is correct. Each zone is
1951 m² in ITM, compared with π × 25² = 1963 m² for a true circle. `ST_Buffer` draws a 32-sided
polygon, which is 0.6% smaller. The three `ST_Transform` / `ST_Buffer` calls are most of the
0.39 ms scan.

## 15. At-risk lanes: `at_risk(25)`

```
 Nested Loop Semi Join  (cost=0.26..89572.88 rows=1 width=8) (actual time=0.169..1.627 rows=2 loops=1)
   ->  Seq Scan on cycles_cyclelane l  (cost=0.00..96.25 rows=1425 width=145) (actual time=0.003..0.075 rows=1425 loops=1)
   ->  Index Scan using hazard_location_gist on cycles_hazardreport h  (cost=0.26..62.78 rows=1 width=32) (actual time=0.001..0.001 rows=0 loops=1425)
         Index Cond: (location && st_expand(l.geometry, '0.0003846153846153846'::double precision))
         Filter: (st_dwithin(location, l.geometry, '0.0003846153846153846'::double precision) AND st_intersects(st_transform(st_buffer(st_transform(location, 2157), '25'::double precision, ''::text), 4326), l.geometry))
         Rows Removed by Filter: 0
 Planning Time: 0.119 ms
 Execution Time: 1.636 ms
```

Every lane is checked once (1,425 loops), but the inner index scan usually finds no hazard box
nearby, so most lanes never get a buffer built. 2 lanes are returned (ids 4376 and 4728, both
segregated tracks). The cost estimate is high (89,573) because PostGIS functions are priced at
5000 each. The real run time is 1.6 ms, compared with about 505 ms without the prefilter
(`NOTES.md`).
