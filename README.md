<div align="center">

<img src="ui/static/icons/logo.svg" width="180" alt="TrailBear logo: a bear looks over a hill with a winding trail">

# TrailBear

**Your own collection of hiking trails: with maps, elevation profiles and a shade forecast for hot days. Self-hosted, and ready for your AI assistant.**

[![Docker image](https://github.com/CyberDNS/trail-bear/actions/workflows/docker.yml/badge.svg)](https://github.com/CyberDNS/trail-bear/actions/workflows/docker.yml)

[Quick start](#quick-start) · [Features](#features) · [AI assistant](#connect-your-ai-assistant) · [Configuration](#configuration) · [Development](#development)

![Overview map with a trail opened next to it](docs/overview.jpg)

</div>

## Features

- 🗺️ **All trails on one map.** See what you have hiked and what is still to do. Zoom in to see the routes.
- ⛰️ **Elevation profile linked to the map.** Point at a climb and see where it is, or the other way round.
- 📍 **Where am I?** See yourself on the map, and on the trail: distance done and to go, and the ascent still to come.
- 🌳 **Shade in summer.** TrailBear calculates how much of a trail lies in the shade of trees, and where. Sort your trails by it on a hot day.
- 📥 **GPX included.** Tracks are downloaded from a link or uploaded, and kept. Send them from your phone to an app such as Garmin Connect.
- 📓 **Hiking log.** Dates, ratings, weather and notes for every hike.
- 🏷️ **Tags.** Mark trails with your own words, such as *river* or *with kids*, and combine them in the filter.
- 🔎 **Find the right trail.** Filter by tags, distance, ascent, drive time, shade and more.
- 🤖 **MCP server.** Ask Claude or another assistant: *"Which trail under an hour's drive has at least 80 % shade?"*
- 🏠 **Yours.** One container and one SQLite file. No account, no cloud.

| Shade and elevation along the trail | On the phone |
|---|---|
| ![Full window map with elevation profile](docs/trail-map.jpg) | <img src="docs/phone.jpg" width="240" alt="Trail view on a phone"> |

![List of trails sorted by shade](docs/list.jpg)

## Quick start

```bash
docker run -d --name trailbear --restart unless-stopped \
  -p 8080:8080 -v trailbear-data:/data \
  ghcr.io/cyberdns/trailbear:latest
```

Open <http://localhost:8080> and add your first trail. With a GPX link, or a trail
page that links to one, the map, distance and elevation follow by themselves.

Prefer Docker Compose? Take [`docker-compose.yml`](docker-compose.yml) and run
`docker compose up -d`.

The image is built for `amd64` and `arm64`.

> [!WARNING]
> TrailBear has no login. Everybody who can reach it can read and change your
> trails. Keep it in your home network, or put a reverse proxy with
> authentication in front of it.

**Want something to play with?** Connect your assistant and ask it to import the
sample trails: 106 *Traumschleifen*, premium round trails in the German
Saar-Hunsrück region.

## Connect your AI assistant

TrailBear serves the [Model Context Protocol](https://modelcontextprotocol.io) at
`http://<your-server>:8080/mcp` (Streamable HTTP). For Claude Code:

```bash
claude mcp add --transport http trailbear http://localhost:8080/mcp
```

Then just ask:

- *"Add this trail: https://…"*
- *"I hiked the Ehrbachklamm on Sunday, 5 stars, muddy but beautiful."*
- *"Suggest a trail of about 10 km that I have not done yet, with a lot of shade."*

<details>
<summary>All tools</summary>

| Tool | What it does |
|---|---|
| `list_trails`, `get_trail` | Search, filter and sort trails, see one in detail |
| `add_trail`, `edit_trail` | Add or change a trail |
| `list_tags`, `rename_tag` | The tags in use; rename one on all trails, or merge two |
| `upload_trail_gpx` | Store a route from GPX text or `lat,lon,elevation` lines |
| `set_trail_garmin_course` | Link a Garmin Connect course |
| `import_trails_from_asset` | Import a list of trails, by default the sample |
| `list_executions`, `add_execution`, `edit_execution`, `delete_execution` | The dates you hiked a trail |
| `list_impressions`, `add_impression`, `edit_impression`, `delete_impression` | Rating, weather, difficulty and notes of a hike |
| `get_trails_overview` | Charts of your collection |
| `get_driving_info`, `compare_routes` | Driving distance and time between two places |

</details>

## Good to know

**Tracks.** The server looks for the track of every trail: first at its GPX link,
then for a link on the trail's own page. You can also upload a file from the ⋯
menu. A stored track is only replaced when you upload another one, fetch it again
or change the link. A failed download never removes it.

**Shade.** For every 20 m of the track, TrailBear works out whether trees shade
the path at midday in July. It uses the
[canopy height map](https://registry.opendata.aws/dataforgood-fb-forests/) of Meta
and the World Resources Institute, with a resolution of 1 m. This takes 5 to 20
seconds per trail, in the background. Buildings, hills, and trees felled since
about 2020 are not considered.

**Your position** is only used in your browser and never sent to the server. Browsers
allow it over HTTPS only. The page has to stay open while you walk; phones pause it
when the screen is off and continue afterwards.

**Sending GPX files** from the phone to another app needs HTTPS and a browser that
can share files. Otherwise the file is downloaded.

**What leaves your server?** It downloads GPX files and trail pages, and reads the
tree heights around a track from a public bucket. The driving tools send the places
you ask about to Nominatim and OSRM. Your browser loads the map images from
OpenStreetMap or OpenTopoMap.

## Configuration

Everything is stored in `/data/trails.db`. Back up that file and you are safe.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | HTTP port |
| `TRAILS_GPX_SYNC` | `1` | `0` turns off the background download of tracks and the shade analysis |
| `LOG_LEVEL` | `INFO` | Log level |

There is also a REST API, documented at `/docs` of your server.

## Development

Python 3.12+, FastAPI and SQLite; the web UI is plain JavaScript without a build step.

```bash
git clone https://github.com/CyberDNS/trail-bear.git && cd trail-bear
mkdir -p data
export TRAILS_DB_PATH="$PWD/data/trails.db" TRAILS_DB_URL="sqlite:///$PWD/data/trails.db"
uv run mcp-http      # http://localhost:8080
uv run pytest
```

| Path | What |
|---|---|
| `src/mcp_servers/trails/` | Trails: database, REST API, MCP tools, tracks and shade |
| `src/mcp_servers/driving_distance/` | Driving distance tools |
| `src/mcp_servers/web/app.py` | Puts web UI, REST API and MCP into one server |
| `ui/` | Web UI |

`mcp-trails-stdio` and `mcp-driving-stdio` run the MCP servers over stdio. With
`TRAILS_DB_URL=http://<your-server>:8080`, the trails one uses a TrailBear that
runs elsewhere.

Ideas and bug reports are welcome in the
[issues](https://github.com/CyberDNS/trail-bear/issues).

## Credits

Maps © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors and
[OpenTopoMap](https://opentopomap.org) (CC-BY-SA), shown with
[Leaflet](https://leafletjs.com). Tree heights: Meta and World Resources Institute,
CC BY 4.0.

## License

[MIT](LICENSE). Leaflet, included in `ui/static/leaflet`, has its own
[BSD 2-Clause license](ui/static/leaflet/LICENSE).
