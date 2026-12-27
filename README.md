# Map renderer (Gable's fork of Terraink)

This repository is a **fork** of [yousifamanuel/terraink](https://github.com/yousifamanuel/terraink),
used as the map renderer behind [Gable](https://gable.no): it turns an address or a
coordinate into a styled map **image** that Gable places on a customer's website at
publish time. It runs as its own service on our host and is talked to over HTTP only.

Based on Terraink source code. **"Terraink" is a trademark of Yousuf Amanuel, and the
Terraink logo, visual identity and branding assets are copyright © 2026 Yousuf Amanuel,
all rights reserved** (see [TRADEMARK.md](./TRADEMARK.md)). This fork is not affiliated with
or endorsed by the original project. It does not use the Terraink name or logo in its
interface or output, and it ships none of the upstream branding assets.

## Licence

As upstream states: as of **April 3rd 2026**, changes are licensed under
[AGPL-3.0](./LICENSE); code released before that date remains under the
[MIT License](./LICENSE-OLD). Both files are kept unchanged, including the additional
terms in `LICENSE` ("All copies, modifications, or derivative works must retain the
original copyright notice and license text"). Our changes in this fork are AGPL-3.0 as well.

Copyright © 2026 Yousuf Amanuel (AGPL-3.0 part); Copyright © 2026 Ankur Gupta and
Yousuf Amanuel (MIT part); changes in this fork copyright © 2026 Morten Lein.

The corresponding source of the running service is this repository (AGPL-3.0 section 13);
the app's footer links to it.

## What changed from upstream

- **Branding removed.** Upstream's name, logo, favicons, banner, social links, About and
  "support" modals, install prompt, the `terraink.app` credit line drawn on exports, and the
  terraink.app SEO/hosting files are gone. The interface says "Map renderer". Internal storage
  keys and event names inherited from upstream are unchanged (they are not shown to anyone).
- **No watermark.** Exports carry no credit line unless `VITE_APP_CREDIT_URL` is set (it is not).
- **Map data attribution stays on every image**, bottom-right, shrunk to fit and never
  covered by the pin or label. The headless renderer reads the text from the tile source's own
  TileJSON (`© OpenMapTiles © OpenStreetMap contributors` for our own Norway tiles), so the
  attribution is the one the data asks for; `MAP_ATTRIBUTION` overrides it, and a source
  without an attribution is refused.
- **Headless render API** (`server/`, `render.html`, `src/render/main.ts`): a Bun service
  that drives the app's own export path in headless Chromium.
- **Presets** (`presets/*.json`): map styles in the app's theme format plus a `render` block.
  Gable owns them; `paper-warm` and `ink` are the first two, from Gable's warm theme, and
  `paper-warm-3d` is `paper-warm` with extruded buildings and a tilted camera.
- **3D buildings**: a `fill-extrusion` layer on OpenMapTiles' `building` layer
  (`render_height` / `render_min_height`, 6 m when missing, `hide_3d` parts skipped), drawn
  after the roads.
- **Road and place names** (`labels` in a preset): only the road classes and place kinds the
  preset lists, named at most once or twice per image, kept clear of the pin, its label, the
  attribution and the image edges.
- **Land as a drawing** (`POST /land`, `server/land.ts`): the coastline of a box as one small SVG
  path without a colour, from the same tiles, for a map that is part of a page.
- **Self-hosted tiles and glyphs** (`tiles` service, `infra/build-tiles.sh`) and **geocoding
  from Kartverket's address API**, so no render or lookup touches a public map service.

## Render API

The service listens on port 3000 in the container; on our host it is published on
`127.0.0.1:8215` only. There is no authentication, so it must never be exposed publicly.

### `POST /render`

```json
{ "lat": 66.3128, "lng": 14.1428, "zoom": 14, "width": 1200, "height": 800,
  "preset": "paper-warm", "label": "Fjellbakeriet", "marker": true, "format": "png" }
```

Returns `image/png` bytes and an `X-Render-Ms` header.

| Field | Rule |
|---|---|
| `lat`, `lng` | numbers; lat in [-85, 85], lng in [-180, 180] |
| `zoom` | number in [0, 20], MapLibre zoom (512 px tiles) at the output's pixel size |
| `width`, `height` | integers in [64, 2400] |
| `preset` | a file name in `presets/` without `.json` |
| `label` | optional, at most 80 characters: drawn in a box above the pin |
| `marker` | optional, default `true`: a pin at the centre (a dot when flat, a standing pin with its tip on the spot when tilted) |
| `format` | `"png"` (the only format) |
| `pitch` | optional number in [0, 60], camera tilt in degrees; default the preset's `render.camera.pitch`, else 0 |
| `bearing` | optional number in [-180, 180], camera rotation in degrees; default the preset's `render.camera.bearing`, else 0 |
| `buildings3d` | optional boolean: buildings as extruded blocks; default the preset's `render.building3d.enabled`, else `false` |
| `scale` | optional number in [1, 3], default 1: device pixel ratio. The PNG is `width*scale` by `height*scale` with the same map extent, line weights, pin, label and attribution, only sharper; `width*scale` and `height*scale` must stay within 2400 |

`scale` is for images shown at `width` CSS pixels on high-density screens: a 600×400 map at
`scale: 2` is a 1200×800 PNG whose attribution is still legible at 600 px. The request's
`pitch`, `bearing` and `buildings3d` always win over the preset, including `0` and `false`.
The camera centre is the requested point at any pitch, so the pin stays on the spot.

Errors are JSON `{ "error": "..." }`: 400 for bad input or an unknown preset, 502 when the tile
source fails (any tile that fails to load fails the whole render, so a half-blank image is
never returned), 503 when more than 10 renders are waiting, 504 after 30 s.

Renders run **one at a time** in a single shared Chromium. The map is drawn at twice the output
size and scaled down (smoother lines), with SwiftShader software WebGL, so no GPU is needed.
Measured on ash in the container (2026-10-06, Mo i Rana, `X-Render-Ms`): 1200×800 flat
2.3–2.5 s, 1200×800 with 3D buildings at pitch 50 2.0–2.7 s, 600×400 at `scale: 2` 2.2–2.6 s,
and the worst case allowed (2400×1600, 3D, pitch 60) 6.5 s, against the 30 s cap. Presets with
`labels` cost about a second more (same day: 1200×800 flat 3.4–4.0 s, 3D 3.3–3.9 s, 600×400 at
`scale: 2` 3.3–3.5 s): every render opens a fresh browser context, so the glyphs are fetched each
time, and a place cap needs a second placement pass.

### Preset `render` block

| Key | Meaning |
|---|---|
| `lineWidthScale` | multiplies every road, rail and waterway width |
| `layers` | `includeLandcover`, `includeParks`, `includeAeroway`, … (the editor's layer switches) |
| `marker` | `{ fill, stroke }` of the pin |
| `label` | `{ background, text }` of the label box |
| `attribution` | `{ color, backdrop }` of the data attribution |
| `camera` | `{ pitch, bearing }`: the suggested camera, used when the request leaves them out |
| `building3d` | `{ enabled, color, shade, opacity }`: `enabled` is the default for the request's `buildings3d`; `color` is the roof, `shade` the darkest wall, `opacity` 0–1 |

Without a `building3d` block a preset still renders in 3D when asked: the roof is the flat
building colour (lifted a step toward the text colour on a dark map) and the shade is the
roof darkened toward black. MapLibre shades walls with one light, not per face, so `shade`
is turned into the light's intensity (`buildingLight` in
`src/features/map/infrastructure/maplibreStyle.ts`): the wall facing away from the light
comes out at `shade`, the others in between, and its hue follows `color`.

### Preset `labels` block

Road and place names. A preset without `labels` gets none, and its style is exactly what it
was before labels existed (no glyphs, no symbol layers). All sizes are CSS pixels of the output
at `scale: 1`; zooms are request zooms.

```json
"labels": {
  "roads": { "classes": ["motorway", "trunk", "primary", "secondary", "tertiary"], "minZoom": 13 },
  "places": { "kinds": ["town", "suburb"], "maxCount": 2, "size": 10, "letterSpacing": 0.18, "transform": "uppercase" },
  "font": ["Noto Sans Regular"], "size": 11, "letterSpacing": 0.08, "transform": "none",
  "color": "#5c5045", "halo": { "color": "#faf6f0", "width": 1.2 }, "spacing": 700
}
```

| Key | Meaning |
|---|---|
| `roads.classes` | OpenMapTiles `transportation_name` classes to name; nothing else is named. The text is the road's `name`, else its `ref` (`E 6`) unless it carries several |
| `roads.minZoom` | no road names below this zoom (default 13) |
| `places.kinds` | OpenMapTiles `place` classes (`city`, `town`, `village`, `suburb`, …) |
| `places.maxCount` | at most this many place names, the most important (lowest `rank`) first; default 2 |
| `places.size`, `.letterSpacing`, `.transform` | place-name overrides of the shared values |
| `font` | a font stack the glyph server has (ours: `Noto Sans Regular`, `Noto Sans Italic`, `Noto Sans Bold`) |
| `size`, `letterSpacing` (em), `transform` (`none` / `uppercase`) | the road-name type |
| `color` | the ink of every name (default the preset's text colour) |
| `halo` | `{ color, width }`: the outline, and the colour of the plaque under a road name (default the land colour) |
| `spacing` | minimum distance between repeats of one name, at least 600 |

How it is drawn (`src/features/map/infrastructure/labelLayers.ts`, `src/render/main.ts`):

- Road names follow the line, beside it rather than on it, with a plaque in the halo colour
  under them. The plaque is invisible except where it hides a line crossing the name: the halo
  alone cannot do that, because MapLibre caps it near an eighth of the font size and a word gap
  has no glyph to halo.
- Collision is on with generous padding; places sit above roads, so a town's name wins.
- Transparent boxes over the pin and its label, the attribution and a band along every edge
  are placed before any name, so no name is ever under the pin or cut by the frame.
- On a tilted map names lie on the ground (`text-pitch-alignment: map`) and follow the road.
  The far ground, where a name would be drawn at less than 70 % of its height
  (MapLibre's perspective scaling times the foreshortening), is kept clear, so 3D renders
  name only the near and middle ground.
- **Glyphs** come from `GLYPHS_URL`, by default the tile service's
  `http://gable-maps-tiles:3000/font/{fontstack}/{range}` (martin cuts the PBF ranges from the
  Noto Sans TTFs `infra/build-tiles.sh` fetches, pinned by commit and sha256). A failed glyph
  request fails the render, like a tile. Another font is another TTF in `infra/tiles/fonts/`.
- **Only our own hosts.** The render page may reach this server and the tile/glyph hosts and
  nothing else: every other request is aborted and logged (`render: refused requests to …`).

### `POST /land`

```json
{ "west": 11.60, "south": 66.268, "east": 13.10, "north": 66.632, "width": 1600,
  "lakes": false, "places": [{ "lat": 66.578467, "lng": 12.691067 }] }
```

Returns the land inside the box as one drawing. The water is not drawn: it is whatever ground the
drawing stands on.

```json
{ "svg": "<svg xmlns=… viewBox=\"0 0 1600 972\" …><desc>© …</desc><path fill=\"currentColor\" d=\"M912.7 969.4l…z\"/></svg>",
  "width": 1600, "height": 972, "points": 28171,
  "attribution": "© OpenMapTiles © OpenStreetMap contributors",
  "places": [{ "x": 72.74, "y": 14.8 }] }
```

| Field | Rule |
|---|---|
| `west`, `east` | numbers in [-180, 180], `west` less than `east` |
| `south`, `north` | numbers in [-85, 85], `south` less than `north` |
| `width` | integer in [64, 2400]: the drawing's width in its own units. The height follows from the box (Web Mercator) and must come out at 64 or more |
| `lakes` | optional boolean, default `false`: cut lakes and wide rivers out of the land too (not swimming pools, nor water in a tunnel). The sea always is |
| `places` | optional list of at most 200 `{ lat, lng }` inside the box; the answer has them in the same order, in per cent of the drawing: the north-west corner is 0/0, the south-east 100/100. A place outside the box is refused |

- **Who uses it:** Gable's map block (GBL-390) asks once a publish and writes the answer as a file; a visitor's
  page never calls this service.
- **No colour is set.** The land is `currentColor`, so the page's CSS decides. An open-sea box gives
  an empty path (`points: 0`), an inland one a rectangle.
- **The credit must be shown** by whoever shows the drawing: `attribution` is the tiles' own
  (`MAP_ATTRIBUTION` overrides it), and a source without one is refused, as for `/render`. It is also
  in the SVG's `<desc>`, so a saved file still says where it came from, but nobody sees it there.
- **Detail follows the width.** Islands under 0.55 square units and lakes under 2 are left out, and
  lines are simplified to within 0.28 units (less for a shape that would fold up, such as a
  breakwater). The zoom is the lowest whose tiles still hold the smallest island at that width, at
  most the source's own (14); one zoom coarser is used when that would be too many tiles.
- **Limits:** 400 tiles, 30 s and 300 KB of SVG. Over one of them the answer is 422 with the reason
  and what to ask for instead; a drawing is never thinned out in silence to fit. So is a box that
  reaches outside the tiles' bounds, where everything would look like land. Across Norway's border
  the coast is right, but there are no lakes.
- The same request gives the same bytes until the tiles are refreshed. Finished drawings are kept on
  disk (`LAND_CACHE_DIR`, the 200 newest; the key holds the TileJSON, so a refresh starts over).
  `X-Land-Ms` and `X-Land-Cached` tell how it went.

Errors are JSON `{ "error": "..." }`: 400 for bad input, 422 as above, 502 when the tile source or any
one tile fails, 503 when more than 10 drawings are waiting or memory ran out.

How it is drawn (`server/landGeometry.ts`): the `water` layer of every tile is cut at the tile's own
border (plus one sixteenth of a tile step, so that neighbours overlap and no line is left between
them), and the box minus all of it is the land. Each drawing runs in a process of its own
(`server/landWorker.ts`, nice 19, first to go if the container runs out of memory), one at a time in
a queue of its own, so it does not wait for a render or a render for it. Measured on saman
2026-12-27 at a load of 30 to 75: Lovund as above 0.6 to 1.9 s for 60 tiles, 2431 islands and 200 KB
(67 KB packed), under 20 ms from the cache; Trondheim (10.30 to 10.55 E, 63.38 to 63.46 N, 1600 wide)
with the river and lakes 20 KB (8 KB packed). A 2000×1200 3D render took 7.6 to 10.2 s alone and 6.5
to 12.9 s beside drawings that never stopped. A drawing takes up to 240 MB; the largest render allowed
beside the largest drawing peaked at 1.35 of the container's 1.5 GiB.

### `GET /geocode?q=<address>&limit=5`, `GET /reverse?lat=<lat>&lng=<lng>`

```json
{ "query": "ole tobias olsens gate 6 8622 mo i rana", "cached": false,
  "results": [{ "lat": 66.30813, "lng": 14.13573, "displayName": "Ole Tobias Olsens gate 6, 8622 MO I RANA", "type": "Vegadresse" }],
  "attribution": "© Kartverket (CC BY 4.0)" }
```

Answers from Kartverket's open address API (`GEOCODER_URL`, default
`https://api.kartverket.no/adresser/v1`, the distribution URL in Kartverket's catalogue record
<https://kartkatalog.geonorge.no/api/getdata/44eeffdc-6069-4000-a49b-2d6bfc59ac61>, read
2026-11-08; `https://ws.geonorge.no/adresser/v1` serves the same API). `/geocode` uses `/sok`,
`/reverse` uses `/punktsok` (nearest address within 200 m).

- **Terms (read 2026-11-08):** open, no key; licence CC BY 4.0, so every answer carries
  `attribution`; not meant for extracting whole datasets; breaking changes are announced three
  months ahead on <https://geonorge.no/aktuelt/varsler/Tjenestevarsler/>. No rate limit is
  published; calls are still queued and spaced 250 ms apart (judgement).
- **Norwegian addresses only.** `sok` requires every word to match, so a trailing country word
  (`Norge`, `Norway`, `Noreg`, as Gable appends) is dropped first, and a standalone `gt.` is
  spelled `gate`. A query without any number (a bare place name) is answered with no hit
  without asking: Kartverket would return a random address in that place. A foreign address,
  a misspelt street or a joined abbreviation (`Kirkegt.`) finds nothing.
- Results are cached on disk for 30 days, keyed by provider and the normalised query (case,
  commas and whitespace folded), so the same address is asked once and an answer cached from
  the earlier Nominatim geocoder is never served.

### `GET /health`, `GET /presets`

`/health` → `{ ok, browser: "up" | "idle", queue, landQueue, tileUrl, … }`. `/presets` lists the preset names.

`GET /` serves the interactive map editor (the upstream app, de-branded), useful for trying
styles by hand.

## Tiles

Decided by Morten 2026-11-07 (Gable `DECISIONS.md`): our own tiles and Kartverket geocoding, not
OpenFreeMap's public planet and public Nominatim.

- **Service:** `tiles` in `infra/compose.yml`, container (and label `com.gable.project`)
  `gable-maps-tiles`, image `ghcr.io/maplibre/martin:1.16.1`, published on `127.0.0.1:8216`
  for checks from the host. The renderer reaches it as `http://gable-maps-tiles:3000` on the
  compose network. The editor in a browser goes through this server's `/tiles/*` proxy.
- **Data:** `infra/build-tiles.sh` renders Geofabrik's `norway-latest.osm.pbf` with planetiler
  0.10.2's OpenMapTiles profile into `infra/tiles/norway.mbtiles` (gitignored and
  dockerignored), and fetches Noto Sans Regular, Bold and Italic (OFL 1.1) into
  `infra/tiles/fonts/`. Norway only: a render outside Norway is ocean and Natural Earth.
- **Refresh:** `infra/refresh-tiles.sh`, safe unattended (cron). It refuses to start under
  20 GB free on the tiles filesystem or at a 1-minute load of 8 or more or under 12 GB MemAvailable (the build's 10 GB heap plus a margin), takes the lock
  `infra/tiles/.refresh.lock` (shared with `build-tiles.sh`), builds into
  `norway.mbtiles.new`, checks it (`infra/check-mbtiles.py`: size against the live file, metadata,
  the OSM date not older, known tiles in Mo i Rana and Oslo), swaps it in with one rename and
  restarts `gable-maps-tiles` (martin has no reload and keeps serving the file it opened, proven in
  the tests), then checks `/health`, `/catalog` and a tile and rolls back to the old file if that
  fails. The last line is `refresh-tiles: OK <bytes> <seconds>` or `refresh-tiles: FAIL <reason>`;
  exit codes in the script's header. Tests: `infra/test-refresh-tiles.sh` (a throwaway martin
  on fixtures, never the live service). The restart costs a few seconds of tiles. No cadence is
  set yet (judgement: monthly is plenty for streets).
- **Water polygons:** fetched from osmdata.openstreetmap.de. That host was unreachable from
  saman on 2026-11-08 ("No route to host"), so `WATER_POLYGONS_URL` names another copy, or
  `WATER_POLYGONS_FILE` one already on disk (moved in); the zip is checked member by member.
  The 2026-11-08 build used the Wayback Machine's 2026-01-07 copy
  (`https://web.archive.org/web/20260107000623id_/https://osmdata.openstreetmap.de/download/water-polygons-split-3857.zip`,
  907 893 588 bytes; it serves ~200 KB/s, so it was fetched in 16 parallel byte ranges).
  The last good zip is kept in `infra/tiles/cache/` (0.9 GB, inside the budget) and used when
  the download fails, so a refresh does not need that host or the archive.
- **Disk:** at most 10 GB in all (the hosting go), the old tiles included. The build watches
  all of `infra/tiles/` and stops planetiler above 9.5 GB; the scratch is removed on any exit.
  Measured 2026-11-08 by the first `refresh-tiles.sh` run: 3.0 GB at rest (2.2 GB tiles, 0.9 GB
  kept water zip, fonts), a 7.7 GB peak during the build (`--storage=ram --compress_temp`, 10 GB
  Java heap; planetiler's defaults peaked at 9.1 GiB of scratch alone), 5.0 GB with the new file
  staged beside the live one. The refresh took 10 minutes on saman.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | listen port |
| `LISTEN_HOST` | `0.0.0.0` | listen address; set `127.0.0.1` when it runs outside the container |
| `TILE_URL` | `http://gable-maps-tiles:3000/norway` | TileJSON URL of an OpenMapTiles-schema vector source |
| `MAP_ATTRIBUTION` | (from TileJSON) | attribution text drawn on images and answered by `/land` |
| `GLYPHS_URL` | the tile service's `/font/{fontstack}/{range}` | glyph PBF template for map names |
| `GEOCODER_URL` | `https://api.kartverket.no/adresser/v1` | Kartverket's address API |
| `TILES_DIR` | `infra/tiles` | compose: where `build-tiles.sh` wrote the tile data |
| `GEOCODE_CACHE_DIR` | `/data/geocode` in the image | cache directory (a named volume in compose) |
| `LAND_CACHE_DIR` | `/data/land` in the image | finished `/land` drawings; in the container itself, so each deploy starts empty |

## Develop

```bash
bun install && (cd server && bun install)
bun run build                 # dist/: the editor and render.html
LISTEN_HOST=127.0.0.1 PORT=9057 bun server/index.ts # needs a Playwright Chromium (npx playwright install chromium)
(cd server && bun test)       # input validation, geocoding, labels, land drawings; no live service is asked
bun run dev                   # the editor alone, with Vite
```

## Docker

```bash
cp infra/.env.example infra/.env && chmod 600 infra/.env   # every value may stay empty
infra/build-tiles.sh                                       # the tile data, once
docker compose -f infra/compose.yml up -d tiles            # first time: the network the probe joins
infra/deploy.sh                                            # build HEAD, probe it, swap 8215
infra/deploy.sh --rollback                                 # back to the previous image (again: forward)
infra/deploy.sh --status                                   # current, previous, what 8215 runs
curl -s http://127.0.0.1:8215/health
curl -s -X POST http://127.0.0.1:8215/render -H 'Content-Type: application/json' \
  -d '{"lat":66.3128,"lng":14.1428,"zoom":14,"width":1200,"height":800,"preset":"paper-warm","format":"png"}' \
  -o mo.png
docker compose -f infra/compose.yml down    # stop (the geocode cache volume stays)
```

**Deploy and rollback** (`infra/deploy.sh`, its header has every step and exit code): the image
is built from the commit (`git archive HEAD`; uncommitted changes to tracked files are refused) and
tagged `gable-maps:<12-char sha>` (an existing tag for the commit is reused, so deploying the
live commit again changes nothing). It is first started as a throwaway probe on a free port in
127.0.0.1:9000-9099 on the compose network, with the compose file's environment and no geocode
cache volume, and must answer `/health` and render one PNG; a failed probe leaves 8215 untouched.
Then `gable-maps:previous` := the old `gable-maps:current`, `current` := the new image, and compose
recreates the container (`image: gable-maps:current`, no `build:` in the compose file, so `up -d`
always starts the live image and nothing there can overwrite it). 8215 must then answer `/health`,
run that image id and render; otherwise the old image is put back. Only current + previous are
kept; other `gable-maps:<sha>` tags and the image pushed out of `previous` are removed. Tests:
`infra/test-deploy.sh` (stubs and throwaway tags, never the live service).

The image is multi-stage (app build, server dependencies, runtime with Chromium headless
shell only) and runs as the non-root `bun` user. Compose project `gable-maps`, container
`gable-maps`, subnet pinned to `10.82.13.0/24`, `restart: unless-stopped`, healthcheck on `/health`.

## Attribution

- **Map data**: © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), [ODbL](https://opendatacommons.org/licenses/odbl/)
- **Tile schema**: © [OpenMapTiles](https://openmaptiles.org/)
- **Tiles**: self-hosted, built with [planetiler](https://github.com/onthegomap/planetiler) and served by [martin](https://martin.maplibre.org/)
- **Glyphs**: [Noto Sans](https://notofonts.github.io/), SIL Open Font License 1.1
- **Geocoding**: © [Kartverket](https://www.kartverket.no/), address data under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)
- **Land drawings**: [clipper2-ts](https://github.com/countertype/clipper2-ts), a port of Angus Johnson's Clipper2 (Boost Software License 1.0), and Mapbox's [vector-tile](https://github.com/mapbox/vector-tile-js) (BSD-3-Clause)
- **Map rendering**: [MapLibre GL JS](https://maplibre.org/), BSD-3-Clause
- **Fonts**: SIL Open Font License, see [public/licenses/fonts.txt](./public/licenses/fonts.txt)

## Upstream's acknowledgment

Terraink was inspired by [MapToPoster](https://github.com/originalankur/maptoposter) by
[Ankur Gupta](https://github.com/originalankur), originally released under the MIT license.
