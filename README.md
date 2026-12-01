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

1. Search for a town and zoom to a neighborhood (a few square kilometers works best, since the whole area is simulated on the phone).
2. Tap **Import** to download roads for the visible map area.
3. Use the simulation panel to play, change speed, set the traffic level and switch the overlay between Congestion and Volume.
4. Use the bottom toolbar to edit:
   - **Road**: tap points on the map, set lanes, speed, one-way and road class, then **Add road**. New roads snap to nearby intersections and split existing roads where they start or end on them.
   - **Select**: tap a road to change lanes and speed or delete it. Edits apply to the whole OSM way.
   - **Junction**: tap an intersection and choose None, Stop, Signal or Roundabout. For signals, adjust green and yellow time.
   - **Undo** and **Redo** step through your edits.
5. **Baseline** runs a 5 minute headless simulation and stores its results. After editing, **Compare** runs the same scenario on the edited network and shows the change in average speed, total delay and completed trips.
6. Edits and the baseline are saved in the browser (localStorage) per imported area and restored when you import the same area again. **Export** downloads the scenario as JSON and **Load** reads one back.

## Deploy as a static HTTPS site

`npm run build` produces a static site in `dist/`. Upload it to any static host that serves HTTPS, for example GitHub Pages, Netlify, Cloudflare Pages or an S3 bucket behind CloudFront. HTTPS is required for the service worker and for the "Use my location" button. If you serve from a sub-path, set `base` in `vite.config.ts` accordingly.

## Add to the iPhone home screen

1. Open the deployed HTTPS URL in Safari (not an in-app browser).
2. Tap the Share button.
3. Choose **Add to Home Screen**, then **Add**.

The app then launches full screen with its own icon. Map tiles and live data still need a network connection. The app shell is cached by the service worker.

## Data sources, and why not Google, Apple or Waze

- **Road network**: [OpenStreetMap](https://www.openstreetmap.org/) through the Overpass API. Free, open and usable in a game.
- **Map tiles and search**: OpenStreetMap tiles and Nominatim. These public servers have usage policies, so use them lightly and host your own tiles and geocoder if the app gets heavy use.
- **Traffic volume**: demand is generated from road class. The demand model can take per-road DOT annual average daily traffic (AADT) counts, which are public data, but importing them from files is not in the UI yet (see roadmap).
- **Why not Google Maps, Apple Maps or Waze**: live traffic flow from these services is not offered as an open API for third-party apps, and their terms generally restrict extracting, storing and reusing their data. Check each provider's current terms before relying on them. OSM and DOT data are open and avoid the issue.

## Limitations

- No transit yet. Buses, rail and stops are a later phase (see roadmap).
- Roads are simplified: straight segments between OSM nodes, no turn lanes, pedestrians or parking.
- Roundabouts are modeled as yield-controlled junctions.
- Saved scenarios are an edit log applied to a fresh import. If OpenStreetMap data changes between imports of the same area, some edits may not line up.

## Roadmap

- Transit: bus lines, stops, rail, and mode shift in demand.
- DOT count import: load state DOT AADT and turning-movement counts from files for your area.
- Calibration: tune demand and driver parameters so simulated flows match observed counts.
- Dedicated lanes, turn lanes, and richer signal plans.

## Layout

- `src/data`: Overpass fetch and road network graph
- `src/sim`: simulation core (no DOM, unit tested)
- `src/map`: MapLibre layers and the vehicle canvas overlay
- `src/edit`: edit commands with undo and redo, scenarios, compare
- `src/ui`: search, simulation controls and editing toolbar
