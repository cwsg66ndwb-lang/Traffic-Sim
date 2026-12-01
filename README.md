# Traffic Sim

An iPhone-friendly web app (PWA) for experimenting with the roads and intersections of your own town. Search for a place, import its road network from OpenStreetMap, watch a per-vehicle traffic simulation, then edit roads and intersections and compare the result.

Roads are colored green, yellow or red by congestion, or by traffic volume. Every vehicle is simulated individually (car following, lane changes, stop signs, signals, roundabouts).

## Run

Requires Node 20 or newer.

```sh
npm install
npm run dev -- --host
```

`--host` makes the dev server listen on your LAN. Vite prints a `Network:` URL such as `http://192.168.1.20:5173/`. Open it in Safari on an iPhone that is on the same Wi-Fi network. Plain HTTP on a LAN address is fine for trying the app, but the service worker (offline support) only runs on HTTPS or localhost.

```sh
npm test         # unit tests (vitest)
npm run build    # type check and production build into dist/
npm run preview  # serve the production build locally
```

## Use

1. The map opens on Lebanon, Tennessee (Wilson County). Search for another town if you like, and zoom to a neighborhood (a few square kilometers works best, since the whole area is simulated on the phone).
2. Tap **Import** to download roads for the visible map area.
3. Use the simulation panel to play, change speed, set the traffic level and switch the overlay between Congestion and simulated volume (Sim veh/h).
4. Optional, Tennessee only: tap **Counts**, then **Load TDOT counts** to download TDOT AADT for the imported area. The status line shows how many count segments were downloaded, the AADT year, and how many road segments matched a count (measured) or got an estimate. Then tap **Calibrate** to tune demand so simulated busy-hour volumes on measured roads approach the counts. The status line shows the fit before and after (MAPE, share of roads within 25 percent, R squared, and total simulated/observed ratio). **File** loads counts from a file instead, and **Clear** goes back to class-based demand. Counts and calibration stay in effect after edits and are used by Baseline and Compare.
5. Use the bottom toolbar to edit:
   - **Road**: tap points on the map, set lanes, speed, one-way and road class, then **Add road**. New roads snap to nearby intersections and split existing roads where they start or end on them.
   - **Select**: tap a road to change lanes and speed or delete it. Edits apply to the whole OSM way.
   - **Junction**: tap an intersection and choose None, Stop, Signal or Roundabout. For signals, adjust green and yellow time.
   - **Undo** and **Redo** step through your edits.
6. **Baseline** runs a 5 minute headless simulation and stores its results. After editing, **Compare** runs the same scenario on the edited network and shows the change in average speed, total delay and completed trips.
7. Edits and the baseline are saved in the browser (localStorage) per imported area and restored when you import the same area again. **Export** downloads the scenario as JSON and **Load** reads one back.

## Deploy as a static HTTPS site

`npm run build` produces a static site in `dist/`. Upload it to any static host that serves HTTPS, for example GitHub Pages, Netlify, Cloudflare Pages or an S3 bucket behind CloudFront. HTTPS is required for the service worker and for the "Use my location" button. Production builds use the base path `/Traffic-Sim/` (set in `vite.config.ts`); change it if you serve from elsewhere.

### GitHub Pages

Pushes to `main` run `.github/workflows/deploy-pages.yml`, which tests, builds and deploys `dist/` to https://cwsg66ndwb-lang.github.io/Traffic-Sim/.

One-time setup: in the repository, open **Settings > Pages** and set **Source** to **GitHub Actions**.

## Add to the iPhone home screen

1. Open the deployed HTTPS URL in Safari (not an in-app browser).
2. Tap the Share button.
3. Choose **Add to Home Screen**, then **Add**.

The app then launches full screen with its own icon. Map tiles and live data still need a network connection. The app shell is cached by the service worker.

## Data sources, and why not Google, Apple or Waze

- **Road network**: [OpenStreetMap](https://www.openstreetmap.org/) through the Overpass API. Free, open and usable in a game. The public servers are often overloaded, so requests retry with backoff on 429/502/503/504 and network errors, and fall back across the overpass-api.de, overpass.kumi.systems and maps.mail.ru mirrors. TDOT count requests retry the same way.
- **Map tiles and search**: OpenStreetMap tiles and Nominatim. These public servers have usage policies, so use them lightly and host your own tiles and geocoder if the app gets heavy use.
- **Traffic volume**: without counts, demand is generated from road class. With counts, it is weighted by annual average daily traffic (AADT).
- **TDOT traffic counts**: the public TDOT Traffic Lines feature service, `https://services2.arcgis.com/nf3p7v7Zy4fTOh6M/arcgis/rest/services/Traffic_Lines/FeatureServer/0`. It is open data, needs no key and sends CORS headers, so the browser queries it directly for the imported bounding box. Current data is 2025 AADT. Some segments are measured counts and many local roads are TDOT estimates.
  - Matching: the lines layer has no road names, so each OSM road segment is matched geometrically to the nearest count line within 25 m whose direction is within 30 degrees. Measured counts win near ties against estimates.
  - AADT is a two-way daily total, so it is halved per direction on two-way roads. One-way roads get the full value.
  - Roads with no matching count get the median matched AADT of their road class, or a default per-class value.
  - Calibration compares against busy-hour volume, assumed to be 9 percent of AADT (TDOT K factors are typically 8 to 10 percent).
- **Counts files** (Counts > File), for other states or offline use:
  - GeoJSON FeatureCollection of LineString, MultiLineString or Point features with an `AADT` (or `aadt`, `adt`) property, two-way vehicles per day, coordinates in WGS84.
  - CSV with a header row containing `lat`, `lon` (or `lng`) and `aadt`, plus an optional `year`. Each row is a point count assigned to the nearest road within 25 m (both directions).
- **Why not Google Maps, Apple Maps or Waze**: live traffic flow from these services is not offered as an open API for third-party apps, and their terms generally restrict extracting, storing and reusing their data. Check each provider's current terms before relying on them. OSM and DOT data are open and avoid the issue.

## Limitations

- No transit yet. Buses, rail and stops are a later phase (see roadmap).
- Roads are simplified: straight segments between OSM nodes, no turn lanes, pedestrians or parking.
- Roundabouts are modeled as yield-controlled junctions.
- AADT is an annual average daily total, not a peak or time-of-day profile. The simulation runs one steady busy hour.
- Most local-road values in the TDOT layer are estimates, not counts.
- Count matching can miss roads whose OSM geometry is more than 25 m from the TDOT line.
- Calibration only scales overall demand and per-intersection trip weights, and it fits volumes on measured roads only. On a small or disconnected import the simulated network can saturate before it reaches the counts, so the fit can stay loose.
- The user interface has not yet been tested in a real browser. The simulation, loader and calibration code is covered by unit tests.
- Saved scenarios are an edit log applied to a fresh import. If OpenStreetMap data changes between imports of the same area, some edits may not line up.

## Roadmap

- Transit: bus lines, stops, rail, and mode shift in demand.
- DOT counts: TDOT AADT loading and file import are in the app. Next: other state DOT services and turning-movement counts.
- Calibration: demand calibration against AADT is in the app. Next: driver parameters, time-of-day profiles and a measured vs simulated view per road.
- Dedicated lanes, turn lanes, and richer signal plans.

## Layout

- `src/data`: Overpass fetch, road network graph, TDOT counts loader and counts file parser
- `src/sim`: simulation core, count matching and calibration (no DOM, unit tested)
- `src/map`: MapLibre layers and the vehicle canvas overlay
- `src/edit`: edit commands with undo and redo, scenarios, compare
- `src/ui`: search, simulation controls and editing toolbar
