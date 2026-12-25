# TrailBear

TrailBear is an MCP server (plus REST API and web UI) for tracking hiking
trails, executions, and impressions — built on a modern `src/` Python
package layout with `uv` project metadata.

It started as a general "mcp-servers" collection; the driving-distance MCP
server is still included, but trails is now the primary purpose of this repo.

![TrailBear web UI](docs/screenshot.png)

## Repository layout

```text
.
├── pyproject.toml
├── src/
│   └── mcp_servers/
│       ├── driving_distance/
│       │   └── mcp.py
│       ├── trails/
│       │   ├── mcp.py               # MCP server (stdio/HTTP)
│       │   ├── repository.py        # SQLite-backed repository
│       │   ├── http_repository.py   # Repository client for remote HTTP mode
│       │   ├── api.py               # REST API
│       │   ├── tracks.py            # GPX tracks for the maps
│       │   ├── shade.py             # Shade of trees along a track
│       │   └── server.py            # REST API + web UI, served together
│       ├── web/
│       │   └── app.py
│       └── runners/
│           ├── stdio_driving.py
│           └── stdio_trails.py
├── ui/
│   ├── index.html
│   └── static/
│       ├── app.js, app.css          # List, filters, overview map
│       ├── trail.js, trail.css      # Trail view
│       ├── profile.js               # Elevation profile
│       └── leaflet/                 # Leaflet 1.9.4 (map library)
├── smoke_test.sh
├── Dockerfile
├── docker-compose.yml
└── assets/
```

## Install (uv)

```bash
uv venv
source .venv/bin/activate
uv pip install -e .
```

## Run servers

HTTP MCP server (driving distance):

```bash
mcp-http
```

Driving distance stdio server:

```bash
mcp-driving-stdio
```

Trails stdio server:

```bash
mcp-trails-stdio
```

## Driving distance MCP tools

- `get_driving_info`
- `compare_routes`

The MCP Streamable HTTP endpoint is served directly at `/`.

## Trails MCP tools

- `import_trails_from_asset`
- `list_trails`
- `get_trail`
- `add_trail`
- `edit_trail`
- `add_execution`
- `edit_execution`
- `delete_execution`
- `add_impression`
- `edit_impression`
- `delete_impression`
- `list_executions`
- `list_impressions`
- `set_trail_garmin_course` (Garmin URL only)
- `upload_trail_gpx` (a GPX file, or `lat,lon,elevation` lines)

`add_impression` requires an existing `execution_id`.
Use `add_execution` first when needed.

By default the trails database lives at `data/trails.db` (repo-local, created
automatically on first run — see [Data / first-time setup](#data--first-time-setup)).

Override with env var:

```bash
TRAILS_DB_URL=sqlite:///absolute/path/to/trails.db
```

## Data / first-time setup

The SQLite database (`data/trails.db`) and its backups are **not** checked
into the repo — they hold personal trail data and are gitignored. When you
clone the repo, `data/` starts empty.

No manual setup is required: the tables (`trails`, `executions`,
`impressions`) are created automatically (`CREATE TABLE IF NOT EXISTS`) the
first time a server touches the database. Just run any of the servers above
and `data/trails.db` will be created for you.

If you want to seed some starter trails, use the `import_trails_from_asset`
MCP tool against a GeoJSON/JSON file (see `assets/`), or start from an empty
database and add trails via `add_trail`.

To point at a database somewhere else instead (e.g. a shared location or an
existing export), set the env var before starting a server:

```bash
export TRAILS_DB_PATH=/absolute/path/to/trails.db   # HTTP server
# or
export TRAILS_DB_URL=sqlite:///absolute/path/to/trails.db  # stdio server
```

## Maps

The web UI has an overview map with the start point of every trail (🗺 next to
the card and list buttons, filters apply), and the routes when zoomed in. Each trail opens in its own view with
the full track on a map; its address (`/#/trail/<id>`) can be bookmarked.
The elevation profile and the map are linked: pointing at one shows the distance
from the start and marks the same place in the other.

**Get GPX** downloads the track. On phones it is **Send GPX** and opens the share
sheet, to pass the file on to an app such as Garmin Connect. The browser only
offers this over HTTPS; otherwise the file is downloaded.

Each trail has one stored track, kept in the database as the original GPX file.
It gets there in one of two ways:

- **Upload** a GPX file from the ⋯ menu of the trail, or with the MCP tool
  `upload_trail_gpx`.
- **Download** from the trail's GPX URL. The server does this by itself for every
  trail without a track. If the trail has no GPX URL, the link on the trail's own
  page is used and saved as its GPX URL. If the GPX URL is broken, the trail
  view offers the link from the page as a replacement.

A stored track only changes when you upload another file, use "Fetch track again" or
change one of the trail's URLs. An uploaded track is only replaced by another
upload or by "Fetch track again" (after a confirmation), and a failed download keeps
the track that is there. Failed automatic downloads are retried once a
day. Set `TRAILS_GPX_SYNC=0` to turn the automatic download off.

Distance, ascent and descent are calculated from the track. They fill in fields
of the trail that are empty; to replace existing values, use "Use the
track's figures" in the trail view.

### Shade

For every track, TrailBear calculates how much of it lies in the shade of trees
at midday in July. The trail view shows the percentage and where the sunny parts
are; the list can be sorted and filtered by it, also through the MCP tools.

It uses the [canopy height map](https://registry.opendata.aws/dataforgood-fb-forests/)
of Meta and the World Resources Institute (1 m resolution, CC BY 4.0). The server
reads the area around the track from its public bucket, which takes 5 to 20
seconds per trail in the background. Buildings, the terrain and trees felled
since about 2020 are not considered.

The map images are loaded by the browser from OpenStreetMap or OpenTopoMap.

## Tests

```bash
uv run pytest
```

## Smoke test

```bash
chmod +x smoke_test.sh
./smoke_test.sh http://127.0.0.1:8000
```

## Docker

```bash
docker build -t trailbear .
docker run --rm -p 8080:8080 -v "$(pwd)/data:/data" trailbear
```

Or with `docker compose up`, using the provided `docker-compose.yml`.

Container command uses `mcp-http`, serving the web UI and REST API at `/`
and one combined MCP endpoint (trails + driving-distance tools) at `/mcp`,
all on port 8080.

`mcp-trails-http` remains available separately if you only want the REST
API + UI without the MCP endpoint.

## MCP endpoint

No authentication is done by TrailBear itself — it's expected to run behind
an MCP aggregator or reverse proxy that handles auth. Point your aggregator
or MCP client at:

`https://your-deployment/mcp`
