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

1. The first time you open the app a short help overlay explains the steps (import, play, build roads, remove a road, Insights). Tap **?** in the top bar to reopen it.
2. The map opens on Lebanon, Tennessee (Wilson County). Search for another town if you like, and zoom to a neighborhood (a few square kilometers works best, since the whole area is simulated on the phone).
3. Tap **Import** to download roads for the visible map area.
4. The bottom panel has the play button, speed and live stats. **Layers** opens the overlay choice (Congestion, Cars, Counts, Crashes, Time) and the traffic level. Tennessee only: **Counts** loads TDOT AADT and **Calibrate** tunes demand to it, **Crashes** loads historical crashes and turns on simulated crashes (see Crashes below).
5. **Insights** (top bar) opens a side panel on desktop and a bottom sheet on phones, with the traffic flow prediction, the problem intersections and a rough **Cost** estimate (see Cost estimator below).
6. The toolbar is one row: **Pan**, **Road**, **Select**, **Junction**, **Undo**, **Redo** and **Scenario**. The Scenario menu holds **Baseline**, **Compare**, **Export** and **Load**.
   - **Select**: tap a road to highlight the section between two intersections (orange on the map, with its length in the sheet), then **Delete this section** removes just that stretch. This is how you remove the old piece of road after drawing a realignment. A section ends at the nearest intersection, dead end, signal, stop or roundabout in each direction, so the rest of the same OSM way stays.
     - Leftover stubs: if deleting leaves short dead-end bits (up to 150 m) that only led to the deleted section, the sheet offers **Also remove N leftover dead-end bits**, switched on by default. Tap it to keep them. Longer dead ends are kept, and the sheet says so. If the deletion cuts part of the map off, the sheet warns before you delete.
     - Undo and redo: a section delete is one step in the edit log, so **Undo** restores the section and any stubs removed with it, and **Redo** removes them again. Section deletes are saved with the scenario and in Export and Load like any other edit.
     - *Whole road options* (collapsed) changes lanes and speed or runs **Delete whole road**. These act on the entire OSM way, which can be much longer than the highlighted section.
   - **Junction**: tap an intersection and choose None, Stop, Signal or Roundabout. For signals, adjust green and yellow time.
7. **Baseline** runs a 5 minute headless simulation and stores its results. After editing, **Compare** runs the same scenario on the edited network and shows the change in average speed, total delay and completed trips. With crashes loaded it also shows the change in modeled crashes per year, simulated crash risk and crash-area delay.
8. After each edit the **Predict traffic** card (Insights, Traffic flow) shows how traffic would reroute (see Flow prediction below).
9. Edits and the baseline are saved in the browser (localStorage) per imported area and restored when you import the same area again. **Export** downloads the scenario as JSON and **Load** reads one back.

![Desktop layout](docs/screenshots/after-desktop.png)
![Phone layout](docs/screenshots/after-mobile.png)
![Insights panel on desktop](docs/screenshots/after-desktop-insights.png)
![Insights sheet on a phone](docs/screenshots/after-mobile-insights.png)
![Select a section to delete on desktop](docs/screenshots/delete-select-desktop.png)
![Select a section to delete on a phone](docs/screenshots/delete-select-mobile.png)
![After deleting a section, with the flow card](docs/screenshots/delete-after-desktop.png)

## Building roads

1. Tap **Road**. Green rings mark intersections (zoom in to level 15 or more to see them; a hint tells you when you are too far out). Existing roads highlight when the pointer is over them.
2. Tap where the road starts. Tap a green ring or an existing road to connect to it. The first point is labeled **Start**.
3. Tap the next point. Tap an existing road or intersection to connect the other end. Tap more points to bend the road. On desktop a dashed preview line follows the pointer. On a touch screen the line to the tapped point shows at once.
4. Press **Finish road** (or Enter). The button says which ends are connected, for example "Finish road (start connected, end free)", and the sheet warns when an end is not connected. **Undo point** removes the last point, **Cancel** (or Esc) drops the draft, and a second Cancel leaves Road mode. After finishing you stay in Road mode for the next road.
5. Lanes, speed, one way and road class are under the collapsed **Road options**.

Snapping: a tap snaps to an intersection within 15 m or a road within 12 m, or to within 24 screen pixels, whichever is larger. A point on a road splits that road there so the new road is connected. Points drawn green are connected, orange ones are free. Dragging the map never adds a point, only taps do.

![Road mode on desktop](docs/screenshots/after-desktop-road.png)
![Road mode on a phone](docs/screenshots/after-mobile-road.png)
![Help overlay](docs/screenshots/after-mobile-help.png)

## Crashes

Simulated collisions are driven by historical crash records. This is an experiment aid, not a forecast of real crashes.

**Data source.** The public TDOT_GIS feature service "Tennessee Crashes JAN 2021_JAN 2025", `https://services2.arcgis.com/nf3p7v7Zy4fTOh6M/arcgis/rest/services/Tennessee_Crashes_JAN_2021_JAN_2025/FeatureServer/0` (points, 2000 records per page, CORS enabled, no key). The fields used are `DATEOFCRAS`, `TIMEOFCRAS`, `TYPEOFCRAS` (severity), `TOTALVEHIC`, `MANNEROFCO`, `RELATIONTO`, `LIGHTCONDI` and `WEATHERCON`. Requests use the same retry logic as the other data sources.

**Matching.** Crashes with `RELATIONTO` of INTERSECTION or INTERSECTION RELATED go to the nearest junction within 40 m (nearest road if none). Other crashes go to the nearest road within 30 m, counted on both directions (split equally). Crashes farther away are left unmatched.

**Rate model.** For each road segment and junction, rate = (n + K * prior) / (E + K). n is the observed crash count, E the exposure in millions of vehicles (AADT x 365 x years / 1,000,000, per direction for roads and over all incoming roads for junctions) and K = 0.5 million vehicles of pseudo exposure. The prior is the pooled local rate of the same road class (roads) or control type (junctions), and a placeholder table where the area has no data. Locations with little traffic therefore stay near the class average and busy ones follow their own history. Segment rates are per traversal, so longer segments carry more risk.

**In the simulation.** When a vehicle enters a road segment it draws once against the segment rate and the end junction rate. A crashing vehicle stops (a close follower is involved too), blocks its lane and the traffic behind queues until a clearance time passes: property damage 20 min, possible injury 30 min, minor injury 40 min, serious injury 60 min, fatal 180 min. These clearance times and the default severity mix (used when fewer than 20 crashes matched) are rough assumptions, not Tennessee data. At most 6 incidents are active at once. Red markers show active incidents and the stats panel shows the modeled crashes per year, the simulated crash count and the crash-area delay (approximate: vehicles nearly stopped on or just before a blocked road, which also counts ordinary red-light waits there). Crashes use their own random stream, so turning them on does not change demand.

**Frequency.** The simulation is a busy-hour model of a few minutes, so real crash rates would almost never produce a crash. The Freq button multiplies the crash probability (1x, 10x, 100x, 1000x). Anything above 1x is for watching what a crash does to traffic and is not a forecast. The "modeled crashes per year" figure and the "simulated risk" in Compare are not scaled.

**Edits and CMFs.** Edits change crash rates through crash modification factors (CMFs). These are approximate values and the app labels them that way:

| Edit | Factor | Basis |
| --- | --- | --- |
| Signal to roundabout | 0.52 | FHWA / NCHRP Report 572 style all-severity reduction of about 48 percent |
| Stop, yield or no control to roundabout | 0.53 | about 47 percent reduction (none is assumed equal to stop) |
| Speed limit change | (new / old)^2, clamped to 0.25 to 4 | Nilsson power model, exponent 2 |

No other edit claims a safety effect. New roads and junctions get class or control priors. Compare shows the change in modeled crashes per year (rate x AADT), the change in simulated risk (sum of crash probabilities over the fixed seed run) and the change in the approximate crash-area delay.

**Crash files** (Crashes > File): GeoJSON points with properties such as `severity`, `date`, `time`, `vehicles`, `junction` (the TDOT field names also work), or CSV with a header containing `lat`, `lon` (or `lng`) and optionally `date`, `time`, `severity`, `vehicles`, `junction`. Severity words: pdo or property, possible, minor, serious, fatal. The observation period is taken from the dates (at least 1 year).

**Limitations.** Crash locations are geocoded and some sit away from the road centerline. Only reported crashes are included. The data covers about 4 years. Downloads stop at 60,000 records and the status line then warns that rates are too low (use a smaller area). Without loaded counts, traffic volumes are estimated from road class, so the modeled crashes per year and its comparison with reported crashes are rough. A node crash involves a second vehicle only on a crossing approach that is not held at a red light or stop, so crashes at signals are mostly single-vehicle and their modeled severity skews low, and opposing left-turn conflicts never add a second vehicle. Time of day and weather are covered in their own section below and rest partly on assumptions. Rates are per vehicle and do not model driver behavior. The crash panel and markers have not been exercised in a real browser, and the CMF values should be checked against the [FHWA CMF Clearinghouse](https://cmfclearinghouse.fhwa.dot.gov/) before any real use.

## Time of day and weather

The Time button in the control panel opens a clock slider, a weather select (Clear, Cloudy, Rain, Snow, Fog or Auto, which draws random spells from a seeded generator), a Day traffic toggle and a Risk effects toggle. The map gets a night, dusk or weather tint and a label. Crash probabilities are multiplied by an hour of day factor and a weather factor, with separate tables for junction crashes (applied at nodes) and other crashes (applied on segments). Both tables are normalised so the average over a typical day is 1, so with no time or weather selected the modeled crashes per year stay as before. In bad weather and at night, vehicles also drive slower and keep larger headways. Baseline and Compare use the same clock and weather, so a change can be tested at night or in rain.

Day traffic (default off) scales demand by an assumed hourly volume profile. With it off, Compare runs behave as they did before this feature. With no environment, or the environment switched off, results are identical to earlier versions.

**Problem intersections.** With crashes loaded, the list at the top left ranks junctions by modeled crashes per year under the current time and weather. A junction is flagged as a problem when it has at least 5 matched crashes and its observed count is at least 1.5 times what the area's pooled rate for its control type predicts at its traffic. Flagged junctions get a ring on the map. The ring and the dot in the list are grey near 1x, orange above 1.3x and red above 2x, green below 0.8x. A junction's multiplier is the area wide hour and weather factor times a local factor, which is its own share of dark (or wet) crashes over the area share when it is dark (or wet) now. Each entry lists reasons such as unsignalised control, share of angle crashes and share of night crashes. Tap an entry to pan the map there. The same figures are available in the "Assumed vs measured" panel under the list.

| Item | Source | Notes |
| --- | --- | --- |
| Crash counts by hour of day, junction versus non-junction | MEASURED (TDOT `TIMEOFCRAS`, `RELATIONTO`) | Records without a time are skipped |
| Share of crashes by weather (clear, cloudy, rain, snow, fog) | MEASURED (TDOT `WEATHERCON`) | Unknown values (`--`, Unknown, OTHER, stray numbers) are ignored |
| Share of crashes in daylight, dawn or dusk, dark | MEASURED (TDOT `LIGHTCONDI`) | Used for per-junction night reasons and local factors |
| Hourly traffic volume profile | ASSUMED, generic two-peak urban shape | Denominator for the hourly risk, not measured in Tennessee |
| How often it rains, snows or fogs (exposure) | ASSUMED climatology: clear 58%, cloudy 30%, rain 9%, snow 1%, fog 2% of hours | The crash layer holds only crashes, so exposure is not in the data |
| Traffic in bad weather relative to clear | ASSUMED: rain 0.95, snow 0.7, fog 0.9 | |
| Relative risk by hour and weather | Derived: measured crash share over assumed exposure, so tagged ASSUMED | Shrunk toward 1 (hours, pseudo count 150) or toward a placeholder prior (weather, pseudo count 30), clamped, then normalised |
| Placeholder weather risk prior | ASSUMED literature-style values: rain 1.5, snow 2.0, fog 1.6 | Not verified against a source. Used where data is thin and when no crashes are loaded |
| Placeholder hourly risk with no crashes loaded | ASSUMED, higher at night | |
| Driving effect of weather and darkness | ASSUMED: speed x0.92 and headway x1.15 in rain, x0.75 and x1.5 in snow, x0.85 and x1.3 in fog, x0.97 and x1.05 in the dark | |
| Sunrise and sunset | Computed from latitude and day of year (NOAA style, with 30 minutes of twilight) | Clock is local solar time. Longitude (about 45 minutes in standard time at Lebanon, TN) and daylight saving (up to 1 hour more) are NOT applied, so "dark" can lead the recorded clock hours of the hourly table by that much. About 20 minutes accuracy otherwise |

Every number is also listed with its measured or assumed tag in the app (Assumed vs measured) and by `describeEnvironment()` in `src/sim/environment.ts`.

**Limitations.** The measured crash share by weather divides by an assumed share of hours, so the weather risk is only as good as that climatology. In the Lebanon sample rain crashes are about 8 percent of crashes with known weather against 9 percent assumed hours, so measured rain risk per vehicle comes out near or below 1, not above it. The hourly volume profile is generic and a weekday shape, so weekend and holiday effects are missing. Weather is uniform over the map. Crash records are not split by season, so the sun model only labels the clock. The CMFs in the Crashes section remain unverified approximations and are not changed by time or weather. The Time and weather panel, tint, problem list and map rings have not been exercised in a real browser, only through type checking, the build and unit tests of the pure logic.

## Flow prediction

After you add, connect, change or remove a road, the app predicts how traffic would reroute and draws it on the map. A card in Insights (Traffic flow) says, for example, "About 310 veh/h (26% of trips) would use the new road" (or, for a pure removal, how much traffic the removed road carried that now has to reroute), plus the time saved per trip, how many routes were diverted and how the busiest road changes. The **Predict traffic** button switches it on or off (default on, it clears the layer when off). The select beside it compares with the previous edit or with the original import. **Verify with simulation** runs the normal fixed-seed simulation on both networks and shows its change in average speed, total delay and trips next to the prediction. Both runs use the current junction timing.

**What is drawn.** Roads are coloured by the change in traffic: orange or red for more, blue for less. The width grows with the size of the change (veh/h), and changes under 1 percent of demand are hidden. New roads are a dashed bright cyan line. The largest diverted routes are drawn as wide translucent lines in distinct colours (listed under the card), each with a white dot at its start and a filled ring at its destination, and the old route as a grey dashed line. There are no text labels on the map, because the basemap has no font files.

**How it works.** Trip origins and destinations are drawn from the same weighted samplers the simulation spawns from (counts or road class, calibration, edge boost), with a fixed seed, so the same pairs are used before and after. Trips are assigned to routes by the method of successive averages: each iteration sends every trip down its fastest route at the current congested times, and the result is blended with the previous iterations. Congested time uses the BPR curve, free-flow time x (1 + 0.15 (volume / capacity)^4). If the blend does not settle (relative gap above 0.5), it falls back to free-flow shortest routes. A road that joins two parts of the network that were not connected counts the trips that become possible. The pure code is in `src/sim/predict.ts`, the map layer in `src/map/flowpreview.ts` and the card in `src/ui/flowpanel.ts`. The preview runs 300 ms after the last edit with 250 trip pairs and 5 iterations (the defaults are 400 and 8). On a 30 by 30 grid with about 3,500 road segments that took about 120 ms in Node, and the Lebanon test fixture is much smaller, so a large import may take longer.

| Item | Source | Notes |
| --- | --- | --- |
| Demand weights for trip origins and destinations | Same as the simulation (counts MEASURED where loaded, otherwise class based ASSUMED) | |
| Total demand | The simulation's vehicles per hour x traffic level | Shared across the sampled pairs |
| Lane capacity | ASSUMED: 900 veh/h per lane, 600 per lane on approaches to stops and signals | Not read from data |
| Delay curve | ASSUMED: standard BPR, alpha 0.15, beta 4 | |
| Free-flow speed | Speed limits from the road data | |
| Route choice | ASSUMED: everyone picks the fastest route for current times, no driver differences | |

**Limitations.** The prediction is not the simulation. Trips start and end only at intersections that exist before the edit, so a new road's own end points, and a point where it joins the middle of an existing road, never generate or attract trips. When a new road joins the middle of an existing road, the halves of that road are matched back to it (same way, same direction, on the same line), so they are not counted as new roads. Their flow change is measured against the flow of the road they were cut from. There is no induced demand, so a better network never creates new trips and total demand stays the same. Signal delay, turning delay and intersection queues are not modelled, so a road feeding a congested junction looks better than it is. Pairs are sampled, so small flows are noisy, and a very small edit may show no change. Pairs that no network can route are skipped, as the simulation does, so on a fragmented import the predicted trips are the connected ones. Each pair is shown with its main route only (the one carrying most of its trips). Time saved is measured on pairs reachable in both networks. Vehicle hours saved sums over all assigned trips. The flow preview, card and map layer have not been exercised in a real browser, only through type checking, the build and unit tests of the pure logic (the map feature builder and card text).

## Cost estimator

The **Cost** tab in Insights gives a rough planning-level estimate of what the current edits would cost to build. It is not a quote. Every default unit cost is a placeholder assumption picked as a round number, not taken from any bid tab, DOT price list or other source. Replace them with your local DOT average unit prices (bid tabulations, for example TDOT) and local land costs before using a number for anything. The tab says this at the top.

What it counts:

- New road: lane-miles x cost per lane-mile for the road class (residential, tertiary, secondary, primary). Lanes are counted in both directions, so a two-way road with 1 lane each way is 2 lanes.
- Intersection tie-ins: each point where a new road meets an existing road.
- Traffic control added by the scenario: new stop control, signals and roundabouts.
- Right-of-way land: length x (lanes x 3.65 m + 6 m) x cost per m2. Stretches within 10 m of an existing road are treated as using existing right-of-way and are not charged.
- Structures, after you press **Check buildings, water and rail**: buildings within half the corridor width (acquisition and demolition each), culverts for streams, ditches and drains, bridge deck area for rivers (40 m span), canals (20 m) and water areas (crossed length, at least 20 m) with deck width lanes x 3.6 m + 3 m, and at-grade rail crossings.
- Removed existing roads (section or whole road deletes): pavement removal per lane-mile.

Total = subtotal x (1 + design %) x (1 + contingency %), with design, utilities and oversight at 20% and contingency at 30% by default. The tab also shows an assumed early-stage range of 30% below to 50% above the total, and the change in annual maintenance (added for new lane-miles, saved for removed ones). Removing road is costed as removal work plus a maintenance saving, never as negative construction cost.

Structures come from a separate OpenStreetMap lookup through Overpass: buildings, waterways (river, stream, canal, drain, ditch), water areas (natural=water, reservoirs) and rail (rail, light rail, narrow gauge, tram) within 40 m of each new road. It uses the same mirrors and retry with backoff as Import and shows the retry progress. Until a check succeeds, or after the new roads change, the estimate excludes structures and says so. If the lookup fails, the estimate is still shown without structures and the button changes to **Retry structure check**.

Unit costs are editable under *Unit costs (editable placeholders)*. Changes recompute the estimate at once and are saved in the browser. **Reset to defaults** restores the placeholders.

Not costed: lane and speed changes made with Select, utility relocation, crossings of existing roads with no junction (the tab warns about them), tunnels, terrain, earthwork beyond the per-lane-mile figure, wetlands, soil, permits, traffic control during construction, inflation and financing. Lakes mapped as OSM relations are not fetched. Tunneled or culverted waterways and disused rail are ignored. The Cost tab was checked in headless Chromium at desktop and iPhone sizes with Overpass mocked, not against the live service.

![Cost tab on desktop](docs/screenshots/cost-checked-desktop.png)
![Cost tab on a phone](docs/screenshots/cost-checked-mobile.png)
![Editable unit costs on a phone](docs/screenshots/cost-units-mobile.png)
![Cost tab after a failed structure check](docs/screenshots/cost-error-mobile.png)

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

- Crash simulation is illustrative, see the Crashes section.
- No transit yet. Buses, rail and stops are a later phase (see roadmap).
- Roads are simplified: straight segments between OSM nodes, no turn lanes, pedestrians or parking.
- Roundabouts are modeled as yield-controlled junctions.
- AADT is an annual average daily total, not a peak or time-of-day profile. The simulation runs one steady busy hour.
- Most local-road values in the TDOT layer are estimates, not counts.
- Count matching can miss roads whose OSM geometry is more than 25 m from the TDOT line.
- Calibration only scales overall demand and per-intersection trip weights, and it fits volumes on measured roads only. On a small or disconnected import the simulated network can saturate before it reaches the counts, so the fit can stay loose.
- Most of the user interface has been checked only in headless Chromium with mocked data, not on a real iPhone. The simulation, loader, calibration and cost code is covered by unit tests.
- Saved scenarios are an edit log applied to a fresh import. If OpenStreetMap data changes between imports of the same area, some edits may not line up.

## Roadmap

- Transit: bus lines, stops, rail, and mode shift in demand.
- DOT counts: TDOT AADT loading and file import are in the app. Next: other state DOT services and turning-movement counts.
- Calibration: demand calibration against AADT is in the app. Next: driver parameters, time-of-day profiles and a measured vs simulated view per road.
- Crashes: TDOT crash loading, rate model, simulated incidents and CMF effects are in the app. Time of day and weather weighting are in the app (see below). Next: more CMFs, other states.
- Flow prediction: reroute preview after edits is in the app. Next: induced demand, signal delay and a time-of-day profile.
- Dedicated lanes, turn lanes, and richer signal plans.

## Layout

- `src/data`: Overpass fetch, road network graph, TDOT counts and crash loaders and file parsers
- `src/sim`: simulation core, count matching, calibration, crash risk model, incidents, time of day and weather environment (no DOM, unit tested)
- `src/map`: MapLibre layers, crash markers and the vehicle canvas overlay
- `src/edit`: edit commands with undo and redo, scenarios, compare
- `src/cost`: rough planning-level cost estimate (placeholder unit costs, no DOM, unit tested)
- `src/ui`: search, simulation controls and editing toolbar
