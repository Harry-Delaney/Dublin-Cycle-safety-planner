# Cycle Safe - Dublin Cycle Safety Planner

A location-based web app for cycling in Dublin. It maps bike-share stations, cycle lanes and road
hazards, finds the nearest bikes, scores cycle routes for safety, warns you about hazards while you
ride, and works as an installable app that keeps going offline.

Built with Django (GeoDjango), Django REST Framework, PostgreSQL/PostGIS and Leaflet, running in
Docker behind Nginx on an Azure virtual machine.

**Live site:** https://cyclesafe-harry.denmarkeast.cloudapp.azure.com
**API docs:** https://cyclesafe-harry.denmarkeast.cloudapp.azure.com/api/v1/docs/
**Test login:** `demo` / `cyclesafe-demo`

## Screenshots

| Map overview | Hazards per area |
|---|---|
| ![Map overview](docs/screenshots/map_overview.png) | ![Map layers and hazards per area](docs/screenshots/map_layers.png) |
| **Nearest bikes** | **Hazards nearby** |
| ![Nearest bikes](docs/screenshots/nearest_bikes.png) | ![Hazards nearby](docs/screenshots/hazards_nearby.png) |
| **Danger zones and at-risk lanes** | **Area details on hover** |
| ![Danger zones](docs/screenshots/danger_zones.png) | ![Area info box](docs/screenshots/area_info.png) |
| **Report a hazard** | **Safe route planner** |
| ![Report a hazard](docs/screenshots/report_hazard.png) | ![Routes on the map](docs/screenshots/route_planner.png) |
| **Route safety scores** | **Ride mode alert** |
| ![Route scores](docs/screenshots/route_scores.png) | ![Ride mode](docs/screenshots/ride_mode.png) |
| **Offline mode** | **Offline report queue** |
| ![Offline mode](docs/screenshots/offline_mode.png) | ![Offline queue](docs/screenshots/offline_queue.png) |
| **Installed app (desktop)** | **Installed on iPhone** |
| ![Installed app](docs/screenshots/installed_app.png) | <img src="docs/screenshots/mobile_icon.png" alt="Cycle Safe icon on an iPhone home screen" width="250"> |
| **Phone view** | **API docs (Swagger)** |
| <img src="docs/screenshots/mobile_view.png" alt="Phone view" width="250"> | ![Swagger API docs](docs/screenshots/swagger_api.png) |
| **Hazards table in pgAdmin** | |
| ![The cycles_hazardreport table in pgAdmin](docs/screenshots/pgadmin_hazards.png) | |

## Features

**Map and spatial search**
- Map layers for bike stations, hazards, cycle lanes and areas, with OpenStreetMap or CyclOSM backgrounds
- Areas coloured by hazard count; hovering shows hazards and km of cycle lane
- **Nearest bikes** and **Hazards nearby** searches from a map click or your location
- **Danger zones**: a 10, 25 or 50 m circle around each hazard, with the cycle lanes that pass through one highlighted
- Filters: hazard type, hazards near cycle lanes, lane type, stations with bikes

**Hazard reporting**
- Report, edit and delete hazards; only the reporter (or staff) can change a hazard
- GeoJSON export of the hazards or stations shown

**Safe route planner**
- Pick a start and end point and get up to four cycle routes from the OSRM bike router
- Each route gets a safety score from 0 to 100, worked out in PostGIS from how much of it runs on
  cycle lanes and how many hazards are close to it, and the safest is shown first
- Logged-in users can save routes; saved routes are private

**Ride mode**
- Follows your position while you cycle and alerts you when a hazard is within 100 m, with its
  type and distance
- On phones it also vibrates and sends a notification, and keeps the screen on
- Each hazard alerts once per ride

**Progressive Web App**
- Installable on Android, iPhone and desktop from the site itself
- A service worker caches the app and the latest map data, so it opens offline
- Hazards reported offline are queued in the browser and sent automatically when the connection returns
- Updates itself after each deploy

**Also:** a versioned REST API with Swagger docs, one error format for every API error, a
road-signage visual design, keyboard and screen-reader support, and a phone layout.

## Technology stack

| Layer | Technology |
|-------|------------|
| Database | PostgreSQL 16 + PostGIS 3.4, pgAdmin 4 |
| Backend | Django 5.1 (GeoDjango), Django REST Framework, djangorestframework-gis, django-filter, drf-spectacular, Gunicorn |
| Front end | Leaflet 1.9.4, OpenStreetMap and CyclOSM tiles, Bootstrap 5.3, JavaScript ES modules |
| PWA | Web app manifest, service worker (Cache Storage), IndexedDB offline queue |
| Routing | OSRM bike router (FOSSGIS public server), called server-side |
| Deployment | Docker Compose, Nginx with HTTPS (Let's Encrypt), Azure for Students virtual machine |

## Architecture

```mermaid
flowchart LR
    Browser["Browser / installed PWA<br/>Leaflet, service worker, IndexedDB"]
    OSM["OpenStreetMap tiles"]
    OSRM["OSRM bike router"]
    subgraph VM["Azure VM: Docker Compose"]
        Nginx["Nginx<br/>HTTPS, static files"]
        Web["Django + Gunicorn<br/>REST API"]
        DB[("PostGIS")]
        PgAdmin["pgAdmin"]
    end
    Browser -- "HTTPS 443" --> Nginx -- "frontend network" --> Web
    Web -- "backend network" --> DB
    PgAdmin --> DB
    Web -- "5 s timeout, 10 min cache" --> OSRM
    Browser --> OSM
```

- **Nginx** is the only container with public ports (80 and 443). It handles HTTPS, serves the
  static files and passes everything else to Django.
- **Django** follows the MVC pattern: models and spatial queries in `cycles/models.py`, request
  handling in `cycles/views.py`, GeoJSON output in `cycles/serializers.py`, and the map page in
  `templates/`.
- **PostGIS** is on a private `backend` network that only Django joins, with no published port.
  pgAdmin only listens on `127.0.0.1`.
- The front end is split into ES modules in `static/js/` (entry point `main.js`, every API call
  through `api.js`).
- Data is kept in the `postgis_data` Docker volume across restarts and rebuilds.

## Setup (local)

Requires Docker Desktop and Git.

1. Clone the repository and create the environment file:
   ```bash
   git clone https://github.com/Harry-Delaney/Dublin-Cycle-safety-planner.git
   cd Dublin-Cycle-safety-planner
   cp .env.example .env
   ```
2. Edit `.env`:
   - `DJANGO_SECRET_KEY`: generate one with `python3 -c "import secrets; print(secrets.token_urlsafe(50))"`
   - `POSTGRES_PASSWORD`, `PGADMIN_DEFAULT_EMAIL` and `PGADMIN_DEFAULT_PASSWORD`: your own values
   - `DEMO_USER_PASSWORD`: leave as `cyclesafe-demo` to create the demo account
3. Build and start the containers, then load the data (areas, lanes, stations, demo user and
   sample hazards). The data has to be loaded once with this command:
   ```bash
   docker compose up -d --build
   docker compose exec web python manage.py load_all_data
   ```
4. Optionally create an admin account for `/admin/`:
   ```bash
   docker compose exec web python manage.py createsuperuser
   ```

Migrations and static files run automatically when the web container starts. Open:
- Map: http://localhost:8000
- API: http://localhost:8000/api/v1/ (Swagger docs at `/api/v1/docs/`, OpenAPI schema at `/api/v1/schema/`)
- Admin: http://localhost:8000/admin/
- pgAdmin: http://127.0.0.1:5050 (register a server with host `db`, port `5432` and the
  `POSTGRES_*` values from `.env`)

Ride mode needs location access, which browsers only allow over HTTPS or on `localhost`.

**Useful commands**
```bash
docker compose ps                                      # container status
docker compose logs web --tail 30                      # Django / Gunicorn logs
docker compose exec web python manage.py test cycles   # run the 62 tests
docker compose down                                    # stop (data is kept in volumes)
```
After changing code, run `docker compose up -d --build` again, as the production setup doesn't
reload code automatically.

## Test credentials

| Account | Username | Password | Can do |
|---------|----------|----------|--------|
| Demo user | `demo` | `cyclesafe-demo` | Report hazards, edit or delete their own, save routes |
| Admin | made with `createsuperuser` | your choice | Django admin, and edit or delete any hazard |

## Cloud deployment

The live site runs on an **Azure for Students** virtual machine (Ubuntu, Denmark East) with the
same Docker Compose setup plus `docker-compose.prod.yml`:

- Nginx serves HTTPS with a **Let's Encrypt** certificate, renewed automatically by cron, and
  redirects HTTP to HTTPS; HSTS and the security headers are set by Nginx
- The Azure network security group only allows ports 22 (SSH), 80 and 443
- A multi-stage `Dockerfile` keeps build tools out of the runtime image
- `/health/ready/` checks the database, and Nginx only starts once Django reports healthy
- `scripts/deploy.sh` pulls the latest code, rebuilds, migrates, collects static files and
  restarts the containers, stopping at the first error so the old version keeps running

Full steps are in [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

## User guide

- **Nearest bikes:** click **Nearest bikes**, then click the map (or **Use my location**). The 5 closest stations with bikes are listed with distances.
- **Hazards nearby:** click **Hazards nearby**, set the radius, then click the map.
- **Danger zones:** tick **Danger zones** and choose a size. Lanes that pass through a zone are highlighted.
- **Report a hazard:** log in, click **Report a hazard**, click the map and fill in the form. Click
  your hazard's pin to **Edit** or **Delete** it.
- **Plan a route:** click **Plan a route**, then click a start and an end point (or **From my location**).
  Routes are listed safest first with their score, hazards, share on lanes, distance and time. Log in to **Save route**.
- **Ride mode:** click **Start ride mode** and allow location access. Alerts appear as you approach hazards. Click **Stop ride mode** to finish.
- **Install the app:** click **Install app** in the navbar (Chrome and Edge), or on iPhone use
  **Share > Add to Home Screen** in Safari.
- **Offline:** the app opens with the last data it loaded and shows an offline banner. Hazards you
  report are saved and sent when you're back online. Route planning and new searches need a connection.
- **Filters:** choose options, then click **Apply Filters**. The **Within** distance only applies
  when **Only hazards near cycle lanes** is ticked.
- **Hazards per area:** hover over an area to see its hazards and km of cycle lane; click to zoom in.
- **Export:** the **Export Data** buttons download the hazards or stations shown as GeoJSON.
- **Keyboard:** Tab through the controls (the first Tab shows a "Skip to main content" link). To
  search without a mouse, choose the search, Tab to the map, move it with the arrow keys and press
  **Enter** to use the map centre. **Esc** cancels a search.

## Route safety scoring

Routes come from the OSRM bike router, called by Django in `cycles/routing.py` with up to three
alternatives, a 5-second timeout and a 10-minute cache. Each route is then scored in PostGIS:

```
score = 100 × lane_share − 10 × weighted_hazards     (kept between 0 and 100)
```

- **lane_share:** the route and nearby lanes are moved into Irish Transverse Mercator (EPSG:2157).
  Each lane is buffered by 15 m, the buffers are merged with `ST_Union`, and the length of route
  inside them is divided by the route's full length. 15 m allows for lanes drawn at the road edge
  while the route follows the centre line.
- **weighted_hazards:** hazards within 30 m of the route. A dangerous junction counts twice.

The scoring weights are constants at the top of `cycles/routing.py`. If the router is slow or
unavailable, the API returns a clear 503 message instead of an error page.

## Offline and PWA

- `static/manifest.webmanifest` gives the name, icons, start page and `display: standalone`, so
  the site can be installed. `static/js/pwa.js` registers the service worker and shows the
  **Install app** button when the browser fires `beforeinstallprompt`.
- `static/js/sw.js` (served from `/sw.js` so it controls the whole site) caches the app shell on
  install and deletes old caches on activate. API requests are network-first with the cached copy
  as a fallback; static files are cache-first, as their names include a content hash; pages fall
  back to the offline page. POST requests, admin pages and map tiles are never cached (the
  OpenStreetMap tile policy doesn't allow storing tiles).
- `static/js/offline-queue.js` saves hazards reported offline in IndexedDB (`pending_reports`)
  and sends them in order when the `online` event fires, or through Background Sync where the
  browser supports it. A report the server rejects is dropped with a message; a network failure
  keeps the rest queued.
- Bumping `CACHE_VERSION` in `sw.js` makes browsers install the new version on their next visit.

## Spatial queries

| Query | Used for | PostGIS | Endpoint |
|-------|----------|---------|----------|
| Nearest neighbour | Nearest bikes | KNN `<->`, re-sorted by `ST_DistanceSphere` | `/api/v1/stations/nearest/` |
| Within radius | Hazards nearby, ride mode | `ST_DWithin` prefilter, then `ST_DistanceSphere` | `/api/v1/hazards/nearby/` |
| Distance to lines | Hazards near lanes | `ST_DWithin` prefilter, then `ST_DistanceSphere`, in `EXISTS` | `/api/v1/hazards/near_lanes/` |
| Buffer | Danger zones | `ST_Transform` to ITM (2157), `ST_Buffer`, back to 4326 | `/api/v1/hazards/danger_zones/` |
| Buffer + intersection | At-risk lanes | `ST_DWithin` prefilter, then `ST_Intersects` with each zone, in `EXISTS` | `/api/v1/lanes/at_risk/` |
| Buffer, union, intersection, length | Route safety score | `ST_Buffer`, `ST_Union`, `ST_Intersection`, `ST_Length` in ITM | `/api/v1/routes/score/` |
| Containment | Hazards per area | `ST_Within` | `/api/v1/areas/hazard_counts/` |
| Intersection + length | Km of lane per area | `ST_Intersection`, `ST_Length` | `/api/v1/areas/lane_lengths/` |
| Bounding box | Loading data in an area | `&&` | `?in_bbox=` |

The KNN operator measures in degrees, which put stations in the wrong order in Dublin, so the
closest candidates are re-sorted by real distance in metres.

A distance in metres can't use the spatial index directly, so the radius, near-lane, at-risk and
route searches first run `ST_DWithin` with a slightly too-large radius in degrees (metres ÷ 65,000).
The index finds the few rows inside that box, and only those get the exact metre check.

Django has no database `ST_Buffer`, so `cycles/models.py` adds a small `Buffer` function
(a custom `Func`). Buffers are made in Irish Transverse Mercator (EPSG:2157), where units are
metres, so a 25 m zone is a real 25 m circle, then turned back to 4326 for the map.

The same queries as SQL are in [`docs/demo_queries.sql`](docs/demo_queries.sql), and their
`EXPLAIN ANALYZE` plans, showing where the indexes are used, are in
[`docs/query_plans.md`](docs/query_plans.md).

## API

Base URL `/api/v1/` (old `/api/...` links redirect there with a 308). Interactive docs: `/api/v1/docs/`.
Responses are GeoJSON. Anyone can read; creating hazards and saving routes need login, and only the
reporter (or staff) can edit or delete a hazard.

| Method | Endpoint | Notes |
|--------|----------|-------|
| GET | `/stations/`, `/lanes/`, `/areas/`, `/hazards/` | Lists (filters below) |
| GET | `/stations/nearest/?lat=&lng=&limit=` | `limit` default 5, max 50 |
| GET | `/hazards/nearby/?lat=&lng=&distance=` | metres, default 500, max 5000 |
| GET | `/hazards/near_lanes/?distance=` | metres, default 50, max 1000 |
| GET | `/hazards/danger_zones/?buffer=` | each hazard as a circle polygon; metres, default 25, max 200 |
| GET | `/lanes/at_risk/?buffer=` | lanes crossing any danger zone; metres, default 25, max 200 |
| GET | `/areas/hazard_counts/`, `/areas/lane_lengths/` | adds `hazard_count`, `lane_length_km` |
| POST | `/routes/score/` | body `{"from": [lng, lat], "to": [lng, lat]}`, both inside Dublin; 20 requests a minute |
| POST | `/hazards/` | login required |
| PATCH / DELETE | `/hazards/{id}/` | reporter or staff only |
| GET / POST / DELETE | `/saved-routes/`, `/saved-routes/{id}/` | login required; your own routes only |

Example: report a hazard with `POST /api/v1/hazards/` (logged in):
```json
{
  "type": "Feature",
  "geometry": { "type": "Point", "coordinates": [-6.2652, 53.3306] },
  "properties": { "hazard_type": "pothole", "description": "Deep pothole in the cycle lane" }
}
```
`hazard_type` is one of `pothole`, `poor_visibility`, `dangerous_junction`, `obstruction`, `other`.
The reporter and dates are set by the server. Search results include a `distance_m` field.

Route scoring returns a FeatureCollection, safest first, where each route has `rank`, `score`,
`hazard_count`, `lane_share`, `distance_m` and `duration_s`.

Filters: `has_bikes`, `min_bikes` (stations); `hazard_type`, `mine`, `reported_after` (hazards);
`lane_type` (lanes); `in_bbox` (all).

Every error uses one format, with the matching status (400, 403, 404, 405, 429, 500, 503):
`{"error": {"code": "invalid", "message": "distance must be greater than 0 and no more than 5000.", "details": null}}`.
`details` holds field errors for invalid data, or `{"wait_seconds": ...}` when throttled.

## Database schema

All geometries use SRID 4326 with named GiST spatial indexes (`station_location_gist` etc.), set up
in `cycles/migrations/0002_explicit_indexes_and_saved_routes.py`.

| Table | Geometry | Main fields |
|-------|----------|-------------|
| `BikeStation` | Point | station_id, name, capacity, available_bikes, available_stands (bikes can't exceed capacity) |
| `HazardReport` | Point | hazard_type, description, reported_by (→ User), created_at, updated_at |
| `CycleLane` | LineString | name, lane_type, source |
| `Area` | MultiPolygon | name, code |
| `SavedRoute` | LineString | owner (→ User), name, safety_score, distance_m, created_at |

Danger zones are not stored: they are made on each request from the hazard points.

## Data sources

Open data, CC BY 4.0, loaded from `data/` by `load_all_data`:
- **Bike stations:** [Dublinbikes API DCC](https://data.gov.ie/en_GB/dataset/dublinbikes-api), Dublin City Council (113 stations, downloaded 30 Oct 2026)
- **Cycle lanes:** [Dublin Cycle Infrastructure 2025](https://data.gov.ie/dataset/nta-active-travel-cycle-network-dublin), National Transport Authority (1,425 lanes, clipped to Dublin City)
- **Areas:** [Electoral Divisions DCC](https://data.smartdublin.ie/dataset/electoral-divisions-dcc), Smart Dublin (162 areas)
- **Hazards:** sample hazards written for the demo, plus user reports
- **Routes:** [OSRM bike routing](https://routing.openstreetmap.de/), FOSSGIS, on OpenStreetMap data
- Map tiles © OpenStreetMap contributors and CyclOSM

## Security and accessibility

**Security**
- HTTPS on the live site with HSTS, and HTTP redirected to HTTPS
- `DEBUG=False`, and the secret key and passwords come from `.env`, which is not committed or copied
  into the Docker image
- Only Nginx has public ports; the database is on a private Docker network with no published
  port, and pgAdmin only listens on `127.0.0.1` (reached through an SSH tunnel on the server)
- The web container runs as a non-root user
- Nginx hides its version and is the only place that sets the security headers (HSTS, clickjacking,
  nosniff, referrer policy)
- CSRF protection on every change, login needed to report or save routes, only the reporter or
  staff can edit a hazard, and route scoring is rate-limited

**Accessibility** (designed towards WCAG 2.1 AA)
- Everything works with a keyboard, with a skip link and visible focus outlines
- Labels on all form controls, and search results and errors are read out by screen readers
- AA colour contrast, and a responsive layout with larger buttons on phones

## Known issues

**Data**
- Bike availability is a snapshot from 30 Oct 2026, not live
- Dublinbikes only covers the city centre, so suburbs like Ballymun and Finglas have no stations
- The data has to be loaded once with `load_all_data` after the first start; a fresh database shows an empty map until then
- The Data Overview panel counts hazards when the page loads, so after reporting a hazard it can
  show fewer than the "hazards shown" count until the page is reloaded

**Offline and PWA**
- Map tiles aren't cached, so offline the background map is blank where you haven't looked before
- Offline, only new hazard reports are queued; editing, deleting, saving routes, route planning,
  new searches and ride mode alerts need a connection
- On iPhone there is no install button (use Add to Home Screen, which iOS labels a bookmark), no
  vibration in ride mode, and queued reports send when the app is next open online

**Map and features**
- OSRM only returns alternatives that differ enough, so a trip can have fewer than four routes
- Search highlights clear when you run another search; there is no separate Clear button
- On phones the legend and the area info box overlap and cover part of the map
- Hazards can't be moved, only deleted and re-reported

**Setup**
- pgAdmin keeps the login it was first started with; changing it in `.env` needs the `pgadmin_data` volume removed
- Logging in to `/admin/` replaces the current site login in that browser, so staff permissions
  (edit any hazard) then apply to the map too

## References

- Django: https://docs.djangoproject.com/ (GeoDjango, QuerySets, authentication, CSRF, static files)
- PostGIS: https://postgis.net/documentation/ (KNN, distance, buffer, containment and intersection functions)
- Leaflet: https://leafletjs.com/ (GeoJSON, layers control, choropleth and mobile tutorials)
- Django REST Framework, djangorestframework-gis, drf-spectacular and Bootstrap 5 documentation
- MDN Web Docs: service workers, Cache Storage, IndexedDB, Geolocation and web app manifests
- OSRM API documentation: http://project-osrm.org/docs/v5.24.0/api/
- Module labs: Week 3 (Cities API), Week 5 (proximity search), Week 6 (GeoJSON REST API),
  Week 7 (external APIs and caching), Week 9 (JavaScript interaction), Week 10 (authentication
  and deployment) and Week 11 (hybrid mobile apps)
