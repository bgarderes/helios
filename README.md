# Helios

A private, single-user live map of Southern California: flights, ships, traffic
cameras, earthquakes, satellite heat detections and weather alerts. Every data
source is free. Personal, non-commercial use.

> **Status: phase 9 of 10.** Login, map, earthquakes, weather alerts, traffic cameras,
> flights, satellite heat detections, CHP incidents, road closures, traffic speeds,
> trains, Metro rail, buses, power and water outages, internet health, smoke plumes,
> air quality, fire cross-checks, CAL FIRE incidents, webcams, river cameras, river
> levels, buoys, wind stations, rain radar with a 12-hour forecast, evacuation zones, fire
> perimeters, views, the Now list, My places, phone alerts and the morning brief work.
> Ships are skipped for now (no durable free source; see [Build phases](#build-phases)).
> The other layers come online in later phases (see [Build phases](#build-phases)).

## Requirements

- Node.js 24 LTS or newer (runs the TypeScript server directly; uses the
  built-in `node:sqlite`)
- npm

## Quick start

```powershell
npm install
npm run create-user        # pick a username and a password (12+ characters)
npm run build              # build the frontend into dist/web
npm start                  # serve on http://127.0.0.1:8787
```

Open <http://127.0.0.1:8787> and sign in.

Settings are read from `.env` when it exists. Copy `.env.example` to `.env`
to change them. Every setting has a safe default. Flights and heat detections need free keys
(see [Getting the keys](#getting-the-keys)); `NWS_CONTACT` is optional but requested.
After changing `.env`, restart the server.

### Development

```powershell
npm run dev
```

This runs the backend on :8787 (restarts on change) and Vite on
<http://127.0.0.1:5173> with hot reload. Vite proxies `/api` and `/ws` to the
backend, so the same login and gates apply.

### Account management

There is exactly one account, and there is no signup page and no default password.

| Task | Command |
|---|---|
| Create the account | `npm run create-user` |
| Change its password (signs out every session) | `npm run create-user -- --reset` |
| Start over completely | stop the server, delete the `data/` folder, run `create-user` |

## Security model

- Password hashed with Argon2id (19 MiB, 2 passes).
- Session: 256-bit random token in an `HttpOnly`, `SameSite=Strict` cookie
  (`Secure` when served over HTTPS or `COOKIE_SECURE=true`). The database stores
  only a SHA-256 of the token. Sessions expire after `SESSION_TTL_HOURS` (default 12).
- Login rate limit: 5 failures from one IP lock that IP for 15 min, and 50 failures
  in an hour lock all logins for 15 min. Unknown usernames take as long as wrong passwords.
- Every `/api/*` route (except login) and the `/ws` WebSocket need a valid
  session. Cross-origin POSTs and WebSocket upgrades are refused.
- Strict Content-Security-Policy; the page cannot be framed.
- API keys stay on the server. The browser only ever talks to this backend.
- Binds to `127.0.0.1` by default. **Do not expose it to the public internet.**
  To reach it from your phone, use a private overlay such as Tailscale or an SSH
  tunnel, not port forwarding.

## Configuration

| File | What |
|---|---|
| `config/area.json` | Area of interest. The only place the bounding box is defined. |
| `config/ca-clip.json` | The box with Mexico, Arizona and Nevada cut out (ocean kept). Generated; rebuild with `npm run build-clip` if you change the box. |
| `.env` | Server settings and API keys (see `.env.example`). Never commit it. |

Current box: south 32.50, north 35.45, west -121.00, east -114.10 (California south
of Bakersfield). Point data (quakes, and later fires, flights, ships) is clipped to
the California border using `config/ca-clip.json`, which is traced from the NWS
county shapes of San Diego, Imperial, Riverside and San Bernardino counties
(accurate to about 500 m). Set `"clipToCalifornia": false` to use the plain box.

## Menu and insights

**Look.** Helios follows your device's light or dark setting, map included. On a phone the
menu is a sheet over the map with Now, Places and Layers tabs; tap the bar at its top to
lower it. The app was called BASINWATCH before; its database is still `data/basinwatch.db`,
so the login, places and history carry over.

**Views.** Overview, Commute, Fire, Storm and Transit each switch on only the layers
that fit. Layers sit in six groups; open a layer's arrow for its color key, update
time and notes. Problems show without opening anything. Your choice is remembered in
the browser; a layer added in an update starts on once if it belongs to the Overview. Zoomed out, minor CHP incidents, quakes under M2.5, outages under 100
customers, fixed heat sources, river gauges below flood stage, cameras and buses stay hidden until you zoom in.

**Now.** Up to 10 things that matter most, at most 3 per layer, scored by severity,
size and age, with a lift for anything within 10 miles of a saved place. The scores are
rules of thumb in `web/src/insights.ts`, not an official ranking.

**My places.** Home, work or other points. Click one for events within 10 miles (fires
within 25), air quality and the nearest cameras. Use *Add* and *Move* to set the spot on
the map. Places are stored only in `data/` (git-ignored). Addresses are just a label:
the app never looks them up or sends them anywhere.

**Phone alerts.** Messages to your phone about trouble near My places, through
[Bark](https://bark.day.app), a free iPhone app (see [Setting up phone alerts](#setting-up-phone-alerts)).
Off until you turn them on in the menu, under *My places > Phone alerts*, where you can also
choose the kinds of event, the places and the quiet hours, and send a test.

| Event | Alert | Urgent |
|---|---|---|
| Evacuation order, warning or shelter in place | zone within 3 miles | covering the place |
| Fire (CAL FIRE, or "likely" from satellite) | within 25 miles | within 10 miles |
| Earthquake | M3.5+ within 15 miles, M4.5+ within 50 | M5+ within 50 miles, M6+ within 100 |
| Weather alert covering the place | severe | extreme, or immediate (flash flood, tornado) |
| River | minor flooding within 10 miles | moderate or major |
| Power outage | 1,000+ customers within 3 miles | |
| Wind | gusts of 58+ mph within 10 miles | |
| Air quality | index above 150 at the nearest monitor | |

- One message per event, and another only if it gets worse (a fire passing 100, 1,000 or
  10,000 acres, for example). Restarting the server repeats nothing.
- In quiet hours (10 pm to 7 am by default) only urgent ones are sent; the rest come together
  afterwards. Other messages stop at 20 in 24 hours and wait; urgent ones never do.
- A flood whose gauge could not be checked for a fault yet waits up to 30 minutes.
- A feed that has failed for over an hour, wholly or in part, is reported once, so silence does not look like safety.
- The server waits 2 minutes after a start, so events already under way come as one message.
- Messages name the place and the distance, never its address or position. Without
  `BARK_ENCRYPTION_KEY` Bark's server can read them.
- **Limits.** The computer must be on and awake with the server running. Feeds take minutes
  (satellite fire detections, hours), so this is no early warning and does not replace official
  emergency alerts. A standing flood over two days long is treated as a faulty gauge (see River
  levels). The rules are in `server/notify/rules.ts`.

**Morning brief.** One message a day (7:00 am Pacific unless you change it), under *Phone alerts*:
evacuations and weather alerts covering your places, then temperature, rain, gusts and air quality
at each one for the next 15 hours, crashes and full closures within 5 miles, and nearby fires,
outages, floods and quakes. *Preview* shows it without a phone; *Send it now* sends it right away.

- It needs *Send messages to my phone* on, and comes even in quiet hours.
- If the computer was asleep at that time, it comes on waking, up to 3 hours late. After that, not until the next day.
- The weather is read from NOAA's model for the whole region on this computer (some 30 MB a day),
  so your places are never sent to a weather service.
- What could not be checked in the last hour is named at the end, never passed over in silence.

**Nearest cameras** appear under every incident, closure, outage, quake and fire: road
cameras within 3 miles and webcams within 15. Closest does not mean it faces the event.

**Possibly related** links events that are close in place and time, such as an outage
that began within 90 minutes of a nearby M3.5+ quake or crash, a crash beside a closure,
or an outage under a wind warning. It is a hint, never a confirmed cause.

**Unusual for this hour.** The server keeps hourly averages of three totals (open
crashes, open CHP incidents, customers without power) for 60 days. Once it has 5 earlier
days of the same type (weekday or weekend) at this time of day, a count at least 1.5
times the median and above all those days joins the Now list. The server must be running
to learn; with no browser open it reads just the CHP and outage feeds twice an hour.

## Data sources and keys

| Layer | Source | Key needed | Phase |
|---|---|---|---|
| Earthquakes | USGS FDSN event API | none | 2 |
| Weather alerts | api.weather.gov | none (set `NWS_CONTACT` for the User-Agent) | 2 |
| Traffic cameras | Caltrans CWWP2 CCTV | none | 3 |
| Flights | OpenSky Network | free OAuth2 client | 4 |
| Satellite heat detections | NASA FIRMS (VIIRS NRT) | free MAP_KEY | 4 |
| CHP incidents | CHP CAD feed (media.chp.ca.gov) | none | 5 |
| Road closures & chains | Caltrans CWWP2 lane closures + chain controls | none | 5 |
| Traffic speeds | TomTom Orbis raster flow tiles | free key, no card | 5 |
| Trains | Amtrak via Amtraker; Metrolink GTFS-RT | none for Amtrak; Metrolink key optional | 6 |
| Metro rail & trolley | LA Metro WebSocket; San Diego MTS GTFS-RT | none for Metro; MTS key optional | 6 |
| Buses | LA Metro WebSocket; San Diego MTS GTFS-RT | none for Metro; MTS key optional | 6 |
| Power & water outages | Cal OES (SCE, SDG&E, PG&E); LADWP power and water maps | none | 7 |
| Internet health | IODA, Georgia Tech | none | 7 |
| Evacuation zones | Cal OES, gathered from the counties | none | 9 |
| Fire perimeters | National Interagency Fire Center (WFIGS) | none | 9 |
| Rain radar | NOAA MRMS mosaic | none | 9 |
| Rain forecast, brief weather | NOAA HRRR model (Amazon S3 archive) | none | 9 |
| Smoke plumes, GOES fire points | NOAA Hazard Mapping System | none | 8 |
| Air quality (PM2.5) | EPA AirNow hourly files | none | 8 |
| CAL FIRE incidents | CAL FIRE incident list | none | 8 |
| River levels | NOAA National Water Prediction Service; USGS Water Data API | none | 9 |
| Buoys and coast | NOAA National Data Buoy Center | none | 9 |
| Wind stations | Iowa Environmental Mesonet (airports, RAWS); NOAA NDBC harbors | none | 9 |
| Webcams | ALERTCalifornia, USGS river cameras, NOAA BuoyCAMs; Windy Webcams | none; free Windy key optional | 9 |

### Layer details

**Earthquakes** (USGS, every 60 s). Events of the last 7 days, M1.0 and up
(quarry blasts excluded). Circle size follows magnitude. Color follows age:
red < 1 h, orange < 24 h, yellow < 3 days, grey < 7 days. Clicking a spot with
several events shows the largest and lists the others.

**Weather alerts** (NWS, every 2 min). Active California alerts that reach
into the box, filled by severity: red Extreme, orange Severe, yellow Moderate,
blue Minor. Most NWS alerts have no shape of their own, only a list of
forecast zones, so the server fetches each zone shape once, simplifies it
(~300 m) and caches it in SQLite for 30 days. The first run after a fresh
install takes 10–20 s while those shapes download. Clicking shows every alert
at that spot with its full NWS text.

**Traffic cameras** (Caltrans, camera list every 15 min). In-service cameras
from districts 5, 6, 7, 8, 9, 11 and 12 inside the area, about 1,800. Markers
group into numbered clusters; click a cluster to zoom in. Bright purple
cameras also offer live video, gray-purple ones only stills. Clicking a camera
shows its current still, re-fetched every minute while the drawer is open, and
a **Live video** button when Caltrans lists a stream. Several cameras at one
spot are listed under "Also at this spot".

- The browser never contacts Caltrans. Stills and video pass through this
  server (`/api/cameras/...`), which only accepts cameras from the current list
  and files from that camera's own stream folder. Nothing is written to disk
  or cached, and nothing is recorded.
- Live video is HLS. Safari, and Chrome or Edge from about version 140, play it
  natively. Other browsers (Firefox) show a message instead.
- Caltrans lists more streams than actually work: about 3 in 10 return "not
  found". The drawer checks the stream first and says when it is offline.
  Some stills show Caltrans's own "Temporarily Unavailable" card.
- If one district's list fails, its cameras stay on the map and the row shows
  "partial" with an amber dot (hover for which district).

**Flights** (OpenSky Network, every 30 s). Aircraft inside the box, as
arrows pointing where they are heading, colored by altitude: grey on the
ground, mint < 5,000 ft, light blue < 15,000 ft, blue < 30,000 ft, white
above. Aircraft squawking 7500/7600/7700 turn red. Clicking shows altitude,
speed, heading, climb rate, squawk, aircraft type and country of
registration; the panel follows the aircraft as it updates. Nothing is
stored: there is no flight history or tracking of specific aircraft.

- Sign-in is OAuth2 client credentials. The token lasts 30 min; the server
  keeps it in memory and renews it a minute early or after a 401.
- Credits: the box is about 20 square degrees, which costs 1 credit per
  call. One call every 30 s is 2,880 credits a day, under the 4,000 a free
  account gets. Hover the Flights row to see the credits left today. Below
  200, polling slows down to make the rest last until the daily refill
  (midnight UTC) and the row shows "partial". If OpenSky answers "too many
  requests", the server waits as long as OpenSky says before trying again.
- Like every source, it polls only while a browser is open.

**Satellite heat detections** (NASA FIRMS, every 15 min). VIIRS near-real-time
detections from Suomi NPP, NOAA-20 and NOAA-21 in the last 24 hours. Color
shows age (< 3 h, < 12 h, < 24 h), size shows fire radiative power. These are
hot 375 m pixels seen from orbit, not confirmed fires: refineries, solar
plants and sun-heated ground can show up too, so each spot gets a verdict (next
section). Each satellite is requested separately, with 5 days of history (3 of
the 5,000 requests per 10 min a key allows); if one fails,
the others still show and the row says which is missing.

**Rain radar and forecast** (NOAA, every 4 min). A time bar appears while the layer is on: gray
is the past hour as the radars saw it, blue is the next 12 hours, one picture per hour.

- The forecast is the simulated radar of NOAA's HRRR model (3 km, a new run every hour). It is good
  at where and when a rain band arrives, and poor at the exact spot of single showers. Expect a
  jump between the last radar picture and the first forecast one.
- Both use NOAA's radar colors. Echoes under 5 dBZ are left out of the forecast.
- Mountains block radar beams, so rain can be missing in valleys and the desert.
- The server reads the model files itself (`server/grib.ts`), about 0.5 MB per hour of forecast and
  only while the layer is on. The first load of the 12 hours takes some 10 to 30 seconds.

**Evacuation zones** (Cal OES, every 3 min). Red is an order, yellow a warning, blue shelter in place.

- **An empty map does not mean nobody was told to leave.** Not every county shares its zones here,
  and the list can lag. Follow local officials.
- The list also carries drills and entries nobody cleared. Those that say outright "this is a test"
  are left out (the row counts them). Those unchanged for 14 days turn gray and send no alert.
- The list is briefly incomplete each time Cal OES rebuilds it, so a sudden drop is checked again
  25 seconds later before it is believed.

**Fire perimeters** (NIFC, every 10 min). The mapped edge of a fire, often drawn once a day, so a
fast fire is larger than its outline, and many small fires never get one. Contained fires, and those
without news for 30 days, are brown. Phone alerts measure from this edge when it is closer than the
starting point CAL FIRE gives.

**Fire cross-checks.** Detections within 1.5 km of each other count as one spot,
and each spot is weighed against five things, all listed in the drawer:

| Check | Source |
|---|---|
| Does CAL FIRE list an incident here? | CAL FIRE |
| Did the GOES satellites (a look every 5 min) see heat within 4 km in the last 24 h? | NOAA HMS |
| On how many of the last 5 days was this place hot? | FIRMS history |
| Was smoke mapped over it around the time of detection? | NOAA HMS |
| What does the nearest official monitor within 25 km read? | AirNow |

- **Official fire incident** (pink ring): a listed incident started within 3 km,
  or further for big fires (3 km plus twice the radius of a circle of its size,
  40 km at most), and was burning at the time. A place that was already a steady
  heat source before the fire started stays a fixed source.
- **Likely a fire** (yellow ring): 3 or more GOES scans, or 10 MW and up under
  medium or heavy smoke, or 10 MW and up under light smoke with a monitor above
  AQI 100. It can be a planned or farm burn.
- **Fixed heat source** (grey): hot on 3 or more of 5 days, under 15 MW and not
  seen by GOES. Typical of refineries, landfills and cement plants.
- **Unconfirmed**: everything else, including new or small fires. If GOES data is
  missing, nothing is dismissed as a fixed source.

On 2026-12-15 this sorted 24 spots into 1 likely fire, 20 fixed sources and 3
unconfirmed. It is an estimate, not an official fire report. The limits are at
the top of `server/firecheck.ts`.

**CAL FIRE incidents** (every 5 min). Fires on CAL FIRE's public incident list:
active ones in pink, and grey ones that ended in the last 24 hours, with size,
containment and a link to the incident page (evacuations, maps). The list also has
large fires run by other agencies. Fires under about 10 acres are usually not
listed, new ones can take a while to appear, and the marker is where the fire
started, not its edge.

**Smoke plumes** (NOAA HMS, every 15 min). Plumes of the last 24 hours, outlined
by NOAA from satellite images in daylight only: light, medium or heavy. Smoke
seen from above may not reach the ground and can drift across states.

**Air quality (PM2.5)** (EPA AirNow, every 15 min; readings are hourly). About 50
official monitors in the area with the official AQI colors, each showing its
newest reading of the last 4 hours. The data are preliminary and come from local
air agencies through EPA AirNow.

**Webcams** (lists every 10 min, Windy every 12 hours). One marker per place;
places with several cameras get a button for each.

| Network | What | Terms |
|---|---|---|
| ALERTCalifornia, UC San Diego | about 430 mountaintop and fire-watch cameras, a new picture every few seconds | CC BY-NC-ND 4.0: non-commercial, credited, unaltered |
| USGS river cameras | creeks and rivers beside a water gauge, most hourly (8 live in the area); the drawer shows the level there | public domain |
| NOAA BuoyCAMs | open-ocean panoramas, hourly in daylight (2 buoys in the area) | public domain |
| Windy Webcams (optional key) | beaches, harbors, airports, cities | free tier; credit and link required |

Pictures are fetched only while a camera is open, pass through this server
(`/api/webcams/...`) and are never stored. The time shown is when the picture was
taken. Cameras silent for an hour (a day for rivers, buoys and Windy) are left off. Not
used: HPWREN, whose terms ask for a license for real-time images, and FAA
WeatherCams, which has no open access.

**River levels** (every 10 min). About 280 gauges on rivers, creeks, canals and
reservoirs: NOAA's list, which carries the official flood category, plus USGS gauges
missing from it. A gauge in both is drawn once. Colors are the Weather Service's:
yellow near flood stage, orange minor, red moderate, purple major. The drawer charts
the last 3 days with the flood stages. Level is height above the gauge's own zero,
not depth, and readings are preliminary.

- USGS-only gauges, and many NOAA ones, have no flood stage, so they can never show a flood.
- A gauge that has read above flood stage for two days without a break is greyed out as
  "reading in doubt" and kept off the Now list, because creeks here rise and fall within
  hours. On 2026-12-15 this caught one gauge (Conejo Creek above Highway 101) reporting
  major flooding in dry weather. A real flood longer than two days would be greyed too.

**Buoys and coast** (NOAA NDBC, every 10 min). About 30 buoys and shore stations that
measure waves or water temperature. The number on the ring is the wave height in feet.

**Wind stations** (every 15 min). About 240 stations: airports, fire-weather stations in
hills and canyons (RAWS, which report about hourly) and harbors. Arrows point where the
wind is going; color and number are the gust, or the wind when no gust is reported.
Readings older than 2.5 hours are dropped.

Flood stages, gusts of 40 mph and up and waves of 8 ft and up can join the Now list.

**CHP incidents** (CHP, every 2 min). Every log CHP dispatch has open in the
area: collisions, hazards, fires, closures, weather and other calls, as
warning triangles colored by kind (bigger for injuries, fires and closures;
faded after 2 hours, since dispatch often closes logs late). The drawer shows
the raw dispatcher notes, newest first.

**Road closures & chains** (Caltrans, every 10 min). Lane and full closures
that a Caltrans crew has reported set up (code 1097) and not yet picked up
(1098), as diamonds: red full closure, orange lane closure. Closures more than
6 hours past their planned end are dropped (forgotten pick-ups). Selecting one
draws a dashed straight line to where it ends. Light blue diamonds are chain
control checkpoints with chains required (R-1 to R-3). The LA closure file is
about 13 MB (Caltrans does not compress it); ETags make an unchanged file cost
almost nothing.

**Traffic speeds** (TomTom). Colored flow lines over the roads, green to dark
red, from TomTom's dark flow tiles. Tiles go through this server
(`/api/traffic/...`), which keeps each one for 2 minutes, skips tiles outside
the area, and stops after `TOMTOM_DAILY_TILE_LIMIT` upstream tiles per UTC day
(default 6,000, which keeps a month under the free 200,000). The count is kept
in the database, so restarts do not reset it. Hover the row to see today's
count. When the budget is used, the last tiles stay and the row says so. The
map re-requests tiles every 5 minutes while the layer is on and the tab is visible.

**Trains** (every 30 s; Amtrak every 2 min). Amtrak trains running in the area
(Pacific Surfliner, Coast Starlight, Southwest Chief, Sunset Limited and
others), from Amtraker, a free unofficial mirror of
Amtrak's own train map. Labels show the train number; the drawer shows the
route, next stop with its expected time, and minutes late. Metrolink trains
join when `METROLINK_API_KEY` is set. Hover the row to see which are included.

**Metro rail & trolley** (every 20 s) and **Buses** (every 45 s). LA Metro
vehicles from Metro's public WebSocket (no key). Metro streams every vehicle
every few seconds, about 700 KB per bus cycle, so the server connects, keeps
one full cycle, and disconnects. Trains are colored by line with the line
letter when zoomed in. Metro sends about half of its trains with no line or
trip (often between trips); they show in grey as "line not reported". Buses
appear from zoom 10 (Metro Rapid in red), with the line number from zoom 13.5.
San Diego MTS buses and trolleys join when `MTS_API_KEY` is set. OCTA has no
public realtime feed. Positions older than 10 minutes are dropped.

**Power & water outages** (every 5 min). Current outages from SCE, SDG&E and
PG&E through the state's Cal OES layer (refreshed about every 15 minutes), and
from LADWP through the public layers behind its own outage maps. Yellow bolts
are unplanned, grey-green bolts planned work, blue drops LADWP water outages;
size follows customers affected. Hover the row for the total without power.

- Not covered: city utilities such as Anaheim, Riverside, Burbank, Glendale and
  Pasadena, the Imperial Irrigation District, and water outside LADWP.
- A marker is the outage's approximate center, not its extent.
- Cal OES stores SCE start times as Pacific clock time labeled UTC (7 to 8 hours
  early), and LADWP does the same with restore times. The server corrects both,
  and stops correcting SCE once the feed shows a recent start time. LADWP gives
  no start time.
- If one feed fails, its last outages stay and the row shows "partial".

**Internet health** (IODA, every 10 min). Not a map layer: IODA has no data by
county, only for the state and per network, so the row lists any network below
normal and **Details** opens 24-hour charts. It follows Spectrum, AT&T, Cox,
Frontier, Verizon Wireless, T-Mobile and the state as a whole, with two signals:
*routes* (address blocks announced to the internet) and *answering* (blocks that
reply to probes), each against its own 3-day median. "Below normal" means
routes under 98% or answering under 94%; "likely outage" means either under 80%.
In the 14 days before this was built, normal traffic never crossed those lines.
Smaller California networks with an open IODA alert are listed at the bottom.
It will not show a neighborhood outage or a cell tower down.

**NWS contact.** api.weather.gov asks every client to identify itself with a
way to reach the operator. Put an email address or a URL in `NWS_CONTACT` in
`.env`. It is only sent to api.weather.gov and USGS in the `User-Agent`
header. Without it the app still works and sends a generic identifier.
Caltrans, CHP, LA Metro, Amtraker, Metrolink, MTS, OpenSky, FIRMS, ArcGIS (outages), IODA, NOAA, AirNow, CAL FIRE, ALERTCalifornia, USGS water, the Iowa Mesonet, Windy and Bark get a generic identifier only; TomTom gets only the key.

**Failures.** Each source runs on its own. When one fails, its row in the layer
panel shows a warning and its last good time, its last data stays on the map,
and it retries (15 s, 30 s, 60 s, ... up to its normal interval). Hover the row
to see the error. The other layers are not affected.

**Polling** runs only while at least one browser is connected, and stops one
minute after the last one closes. Two exceptions: the twice-hourly sample for "unusual for
this hour" (CHP and outages), and, with phone alerts on, the feeds they need.

**Slow starts.** Caltrans can take minutes to send its Los Angeles files, so camera lists
(up to 30 days old) and closures (up to 6 hours old) are saved in the database and shown
at once after a restart, marked "Loading" until fresh ones arrive.

### Getting the keys

All free, no payment card. Copy `.env.example` to `.env` first:

```powershell
Copy-Item .env.example .env
```

1. **OpenSky Network** (flights): create a free account at
   opensky-network.org, sign in, open your **Account** page and create an
   **API client**. Put its client ID and client secret in
   `OPENSKY_CLIENT_ID` and `OPENSKY_CLIENT_SECRET`. (Username/password
   sign-in no longer works for the API; it must be an API client.)
2. **NASA FIRMS** (heat detections): on the FIRMS API page
   (firms.modaps.eosdis.nasa.gov/api), request a MAP_KEY with your email
   address; the key arrives by email. Put it in `FIRMS_MAP_KEY`.
3. **TomTom** (traffic speeds): create a free account at developer.tomtom.com
   (no card), open the dashboard and copy the default API key (or create one
   with the Traffic API enabled). Put it in `TOMTOM_API_KEY`.
4. **Metrolink** (optional, trains): request a key on
   metrolinktrains.com/about/gtfs/gtfs-rt-access; it arrives by email. Put it in
   `METROLINK_API_KEY`.
5. **San Diego MTS** (optional, buses and trolleys): request a key on sdmts.com
   under Business Center > App Developers (5 to 7 business days, by email).
   Put it in `MTS_API_KEY`.
6. **Windy Webcams** (optional, beach and airport cameras): create a free account
   on windy.com, then a Webcams API key at api.windy.com/keys. Put it in
   `WINDY_WEBCAMS_KEY`.

### Setting up phone alerts

Alerts go through [Bark](https://bark.day.app): a free, open source iPhone app with no account
and no message limit for normal use. It was chosen over ntfy because its urgent messages can
sound through silent mode and Focus (Apple's Critical Alerts), which ntfy cannot do on an iPhone.

1. Install **Bark** (Bark - Custom Notifications) from the App Store, open it and allow
   notifications, and critical alerts too when it asks.
2. The app shows test addresses like `https://api.day.app/YOUR_KEY/...`. Put that key in
   `BARK_KEY` (pasting the whole address works too). Keep it private: anyone who has it can
   send messages to the phone.
3. Restart the server, open *My places > Phone alerts*, turn them on and send both tests, the
   urgent one with the phone on silent.
4. Optional, recommended: in the app open **Push Encryption**, choose AES256 and GCM, and enter a key
   of 32 letters and digits. Put the same key in `BARK_ENCRYPTION_KEY` and restart. Messages are
   then encrypted on this computer. "Decryption Failed" on the phone means the keys differ.

### After changing keys

Restart the server after editing `.env`. A layer whose key is missing shows
"Key missing · see README"; a wrong key turns the row amber, and hovering it
shows the provider's message.

## Project layout

```
config/area.json      area of interest (shared by server and browser)
server/               Fastify backend (TypeScript, run directly by Node)
  index.ts            routes, auth gates, security headers, WebSocket
  auth.ts             argon2 + sessions
  ratelimit.ts        login attempt limiter
  db.ts               SQLite (login + cache only)
  cache.ts            saved lists that survive a restart
  places.ts           My places (stored locally)
  history.ts          hourly totals for "unusual for this hour"
  geo.ts              geometry helpers, California clip
  sources/source.ts   polling loop, status, failure handling
  sources/quakes.ts   USGS earthquakes
  sources/alerts.ts   NWS alerts + zone shape cache
  sources/cameras.ts  Caltrans camera list
  sources/flights.ts  OpenSky flights, token cache, credit budget
  sources/fires.ts    NASA FIRMS heat detections
  sources/incidents.ts CHP incident feed
  sources/closures.ts Caltrans lane closures + chain controls
  sources/traffic.ts  TomTom traffic tile proxy, cache and daily budget
  sources/transit.ts  LA Metro, MTS, Amtrak and Metrolink vehicles
  sources/gtfsrt.ts   small GTFS-Realtime (protobuf) decoder
  sources/outages.ts  Cal OES and LADWP power and water outages
  sources/internet.ts IODA internet health
  sources/smoke.ts    NOAA smoke plumes and GOES fire points
  sources/air.ts      AirNow PM2.5 monitors
  sources/calfire.ts  CAL FIRE incident list
  sources/webcams.ts  webcam lists and picture pass-through
  sources/rivers.ts   NOAA and USGS river gauges, faulty flood check, 3-day history
  sources/buoys.ts    NOAA buoys and coast stations
  sources/wind.ts     airport, hill and harbor wind stations
  firecheck.ts        official / likely / fixed source / unconfirmed verdicts
  notify/rules.ts     which events near a place deserve a phone alert
  notify/index.ts     sends each event once, quiet hours, feed warnings, settings
  notify/bark.ts      Bark delivery and encryption
  time.ts             fixes feeds that label Pacific time as UTC
  cameras-proxy.ts    pass-through for camera stills and video
scripts/create-user.ts
scripts/build-ca-clip.ts
web/                  Vite frontend (plain TypeScript + MapLibre GL JS)
  login.html, index.html
  src/login.ts, src/main.ts, src/ui/*, src/styles/*
  src/insights.ts     Now scores, nearby, possibly related (pure functions)
  src/layers/*        one file per map layer; theme.ts holds the light and dark map colors
  src/ui/glyphs.ts    icons shared by the menu and the map
data/                 SQLite database (created at first run, git-ignored)
dist/web/             built frontend (git-ignored)
```

## Build phases

1. ✅ Login page, session auth, empty dark map
2. ✅ Earthquakes and weather alerts
3. ✅ Traffic cameras
4. ✅ Flights and satellite heat detections
5. ✅ CHP incidents, road closures and chain controls, traffic speeds
   (map tweaks too: markers above roads, larger quake dots, route shields)
6. ✅ Trains, Metro rail and buses
7. ✅ Power and water outages, internet health
8. ✅ Fire cross-checks: heat detections weighed against CAL FIRE incidents, GOES, smoke plumes
   and air quality
9. ✅ Public webcams (mountain and ocean; beach and airport with a Windy key)
   Then: grouped menu with views, Now list, My places, nearest cameras, possibly related
   events, unusual-for-this-hour history; river cameras, river levels, buoys and wind stations;
   phone alerts near My places; renamed Helios, with a new look, light and dark, and a phone layout;
   rain radar with a 12-hour forecast, evacuation zones, fire perimeters and the morning brief
10. Polish, Raspberry Pi setup with a systemd service

Ships (AISStream) are skipped: AISStream shuts down on 2026-12-31 and takes no
new keys. The durable route is your own AIS receiver, possibly with the Pi.

## Cloudflare Workers Free deployment

Helios can also run as an always-on HTTPS website on **Cloudflare Workers Free (\$0/month, no credit card required)** alongside the local Node.js 24 mode above:

- **Hosting**: Workers Static Assets (`dist/web` / `.cloudflare/output/v1/workers/default/assets`), a thin Worker (`worker/index.ts`), and a singleton SQLite-backed Durable Object (`HeliosHub` in `worker/hub.ts`) using WebSocket Hibernation and a 15-minute Cron safety wake-up.
- **Free-tier adaptations** (to stay inside 10 ms CPU, 50 external subrequests, and 6 concurrent outbound connections):
  - Alarms poll **1 due source per tick** (with Caltrans cameras/closures updating incrementally and NWS alert zones capped per poll until cached).
  - Heavy public files stream straight through the Worker (`< 1 ms` CPU) and parse in the browser: **Caltrans District 7 LA closures (~13 MB)** via `/api/closures-raw/lcs7` (`shared/closures-parse.ts`) and **NOAA HRRR GRIB2 weather slices** via `/api/hrrr/slice` (`shared/grib.ts`, drawn onto a canvas layer in `web/src/layers/radar.ts`).
  - Unattended 7:00 am morning brief weather uses **NOAA NWS gridpoint JSON** (`api.weather.gov`, rounded to 2 decimal places / ~1.1 km and cached 30 days) in `server/notify/nws-brief.ts` instead of server-side GRIB2 decoding.
  - Authentication uses a **256-bit random Access Key** verified with SHA-256 + constant-time comparison (`< 0.1 ms` CPU) instead of native `@node-rs/argon2`, while keeping the same `HttpOnly; SameSite=Strict; Secure` session cookie, rate limits, and strict CSP.
- **Revised privacy model**: In Cloudflare mode, Helios is reachable over the public HTTPS internet behind its login screen, API keys live as encrypted Worker secrets, and `My places` / history live in Cloudflare Durable Object SQLite (not only on local `data/`). Local `npm run dev` / `npm start` remains untouched for loopback/Tailscale/Raspberry Pi hosting.

### Deploy commands

```powershell
npx cf auth login                                           # once per machine
node scripts/prepare-cf-secrets.ts                          # reads .env into git-ignored data/cf.secrets.json
npm run cf:deploy -- --secrets-file data/cf.secrets.json
Remove-Item data/cf.secrets.json                            # remove temp secrets file right away
# First-time seed only: upload a temporary SETUP_TOKEN secret, seed, then delete SETUP_TOKEN immediately
npx cf workers secrets update --worker helios --type secret_text SETUP_TOKEN
$env:SETUP_TOKEN = "<same token>"
node scripts/seed-cloudflare.ts --url https://helios.<subdomain>.workers.dev
# Delete SETUP_TOKEN in Cloudflare dashboard/API so /api/admin/seed permanently returns 404
```

For ongoing checks: `npm test`, `npm run cf:typecheck`, `npm run cf:build`, and `npx cf observability tail --worker helios`.

## Credits

Basemap: [OpenFreeMap](https://openfreemap.org) dark style, © OpenMapTiles,
data © OpenStreetMap contributors, recolored for light and dark. Map rendering: MapLibre GL JS.
Design rules: [apple-design-skill](https://github.com/dickwu/apple-design-skill) (MIT).
Font: Apple's system font on Apple devices, [Inter](https://rsms.me/inter/) (OFL) elsewhere.
