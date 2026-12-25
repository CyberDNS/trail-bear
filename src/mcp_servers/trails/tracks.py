"""GPX tracks for the maps: parsing, downloading, storage, analysis and background sync.

Each trail has one stored track, kept as the original GPX file. It is either
uploaded or downloaded from the trail's GPX URL. When that URL is missing or
broken, the trail's own web page is searched for a GPX link.

Only an explicit refresh replaces an uploaded track, and a failed download never
removes the stored track.
"""

from __future__ import annotations

import ipaddress
import json
import logging
import math
import re
import socket
import sqlite3
import threading
from collections.abc import Iterator
from contextlib import closing, contextmanager
from functools import lru_cache
from html import unescape
from pathlib import Path
from urllib.parse import urljoin
from xml.etree import ElementTree
from xml.sax.saxutils import escape

import httpx

from .shade import STEP_M, VERSION as SHADE_VERSION, ShadeError, analyse_shade

logger = logging.getLogger("trailbear.tracks")

MAX_BYTES = 10 * 1024 * 1024
RETRY_FAILED_AFTER = "-1 day"

# A track is a list of segments; a segment is a list of [lat, lon, elevation].
Segments = list[list[list[float | None]]]


class TrackError(ValueError):
    """The track could not be fetched or read; the message is shown to the user."""


# ── Parsing ───────────────────────────────────────────────────────────────────


def parse_gpx(data: bytes) -> Segments:
    # GPX never needs a DTD; refusing it rules out entity-expansion attacks.
    if b"<!DOCTYPE" in data or b"<!ENTITY" in data:
        raise TrackError("Not a valid GPX file")
    try:
        root = ElementTree.fromstring(data)
    except (ElementTree.ParseError, ValueError, LookupError) as exc:
        raise TrackError("Not a valid GPX file") from exc

    segments = [_points(seg, "trkpt") for seg in root.iterfind(".//{*}trkseg")]
    segments = [seg for seg in segments if len(seg) > 1]
    if not segments:  # some exports hold a planned route instead of a track
        segments = [_points(rte, "rtept") for rte in root.iterfind(".//{*}rte")]
        segments = [seg for seg in segments if len(seg) > 1]
    if not segments:
        raise TrackError("The GPX file contains no track")
    return segments


def _points(parent: ElementTree.Element, tag: str) -> list[list[float | None]]:
    points: list[list[float | None]] = []
    for node in parent.iterfind(f"{{*}}{tag}"):
        lat, lon = _number(node.get("lat")), _number(node.get("lon"))
        if lat is None or lon is None or abs(lat) > 90 or abs(lon) > 180:
            continue
        points.append([lat, lon, _number(node.findtext("{*}ele"))])
    return points


def _number(text: str | None) -> float | None:
    try:
        value = float(text or "")
    except ValueError:
        return None
    return value if math.isfinite(value) else None


def gpx_from_text(text: str, name: str) -> bytes:
    """Accept a GPX file, or one "lat,lon" or "lat,lon,elevation" per line."""
    text = text.strip()
    if text.startswith("<"):
        return text.encode()
    points = []
    for number, line in enumerate(text.splitlines(), 1):
        if not line.strip():
            continue
        values = [_number(value) for value in line.split(",")]
        if len(values) not in (2, 3) or None in values or abs(values[0]) > 90 or abs(values[1]) > 180:
            raise TrackError(f"Line {number} is not lat,lon or lat,lon,elevation: {line.strip()[:60]}")
        elevation = f"<ele>{values[2]}</ele>" if len(values) == 3 else ""
        points.append(f'<trkpt lat="{values[0]}" lon="{values[1]}">{elevation}</trkpt>')
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<gpx version="1.1" creator="TrailBear" xmlns="http://www.topografix.com/GPX/1/1">\n'
        f"<trk><name>{escape(name)}</name><trkseg>\n" + "\n".join(points) + "\n</trkseg></trk></gpx>\n"
    ).encode()


# ── Statistics ────────────────────────────────────────────────────────────────

STAT_FIELDS = ("distance_km", "elevation_gain_m", "elevation_loss_m")


def track_stats(segments: Segments) -> dict[str, float | int | None]:
    """Distance, ascent and descent; the latter are None without elevation data."""
    metres = sum(_distance_m(a, b) for seg in segments for a, b in zip(seg, seg[1:]))
    gain = loss = 0.0
    has_elevation = False
    for seg in segments:
        elevations = [point[2] for point in seg if point[2] is not None]
        if len(elevations) < 2:
            continue
        has_elevation = True
        # Changes below 1 m are ignored until they add up, because recorded
        # tracks jitter by some decimetres.
        reference = elevations[0]
        for elevation in elevations[1:]:
            change = elevation - reference
            if abs(change) >= 1:
                gain += max(change, 0)
                loss += max(-change, 0)
                reference = elevation
    return {
        "distance_km": round(metres / 1000, 3),
        "elevation_gain_m": round(gain) if has_elevation else None,
        "elevation_loss_m": round(loss) if has_elevation else None,
    }


def _distance_m(a: list[float | None], b: list[float | None]) -> float:
    lat_a, lat_b = math.radians(a[0]), math.radians(b[0])
    h = (
        math.sin((lat_b - lat_a) / 2) ** 2
        + math.cos(lat_a) * math.cos(lat_b) * math.sin(math.radians(b[1] - a[1]) / 2) ** 2
    )
    return 2 * 6_371_000 * math.asin(math.sqrt(min(h, 1)))


# ── Simplified lines ──────────────────────────────────────────────────────────


@lru_cache(maxsize=1000)
def _outline(segments_json: str) -> list[list[list[float]]]:
    """[lat, lon] lines that stay within 10 m of the track, with far fewer points."""
    return [
        [[round(p[0], 5), round(p[1], 5)] for p in _simplify(segment, 10)] for segment in json.loads(segments_json)
    ]


def _simplify(points: list[list[float | None]], tolerance_m: float) -> list[list[float | None]]:
    """Douglas-Peucker."""
    stretch = math.cos(math.radians(points[0][0]))
    xy = [(p[1] * stretch * 111_195, p[0] * 111_195) for p in points]
    keep = {0, len(points) - 1}
    ranges = [(0, len(points) - 1)]
    while ranges:
        first, last = ranges.pop()
        (ax, ay), (bx, by) = xy[first], xy[last]
        dx, dy = bx - ax, by - ay
        squared = dx * dx + dy * dy
        farthest, distance = 0, tolerance_m
        for i in range(first + 1, last):
            px, py = xy[i][0] - ax, xy[i][1] - ay
            f = max(0, min(1, (px * dx + py * dy) / squared)) if squared else 0
            off = math.hypot(px - f * dx, py - f * dy)
            if off > distance:
                farthest, distance = i, off
        if farthest:
            keep.add(farthest)
            ranges += [(first, farthest), (farthest, last)]
    return [points[i] for i in sorted(keep)]


# ── Downloading ───────────────────────────────────────────────────────────────


def _refuse_internal_hosts(request: httpx.Request) -> None:
    # URLs are user input, and the server may sit in a private network. This
    # hook runs for every redirect hop as well.
    if request.url.scheme not in ("http", "https"):
        raise TrackError("Only http and https links are supported")
    try:
        infos = socket.getaddrinfo(request.url.host, request.url.port or 443, type=socket.SOCK_STREAM)
    except (OSError, UnicodeError) as exc:
        raise TrackError(f"Host not found: {request.url.host}") from exc
    if any(not ipaddress.ip_address(info[4][0]).is_global for info in infos):
        raise TrackError("Links to internal addresses are not allowed")


def _download(url: str) -> tuple[bytes, str]:
    """Return the body and the final URL after redirects."""
    try:
        with (
            httpx.Client(
                timeout=20,
                follow_redirects=True,
                headers={"User-Agent": "Mozilla/5.0 (compatible; gpx-fetch/1.0)"},
                event_hooks={"request": [_refuse_internal_hosts]},
            ) as client,
            client.stream("GET", url) as response,
        ):
            if response.status_code != 200:
                raise TrackError(f"The server answered with HTTP {response.status_code}")
            body = bytearray()
            for chunk in response.iter_bytes():
                body += chunk
                if len(body) > MAX_BYTES:
                    raise TrackError("The file is too large")
            return bytes(body), str(response.url)
    except (httpx.HTTPError, httpx.InvalidURL) as exc:
        raise TrackError(f"Download failed ({type(exc).__name__})") from exc


def find_gpx_link(html: str, base_url: str) -> str | None:
    """Return the page's GPX link, or None if there is none or no single one."""
    text = unescape(html.replace("\\/", "/"))
    links = set(re.findall(r"https?://[^\s\"'<>\\]+?\.gpx\b", text, re.IGNORECASE))
    if not links:
        hrefs = re.findall(r"href=[\"']([^\"'<>]+?\.gpx)[\"']", text, re.IGNORECASE)
        links = {urljoin(base_url, href) for href in hrefs}
    return links.pop() if len(links) == 1 else None


def fetch_track(gpx_url: str | None, page_url: str | None) -> tuple[bytes, str]:
    """Return a GPX file that holds a track, and the URL it came from."""
    gpx_error: TrackError | None = None
    if gpx_url:
        try:
            return _download_track(gpx_url), gpx_url
        except TrackError as exc:
            gpx_error = exc

    if page_url:
        try:
            html, final_url = _download(page_url)
            link = find_gpx_link(html.decode("utf-8", "replace"), final_url)
            if link and link != gpx_url:
                return _download_track(link), link
            page_error = "no GPX link found"
        except TrackError as exc:
            page_error = str(exc)
        if gpx_error:
            raise TrackError(f"GPX link: {gpx_error}. Trail page: {page_error}")
        raise TrackError(f"Trail page: {page_error}")

    raise TrackError(f"GPX link: {gpx_error}" if gpx_error else "The trail has no GPX link or page")


def _download_track(url: str) -> bytes:
    data = _download(url)[0]
    parse_gpx(data)  # raises if there is no track in it
    return data


# ── Storage ───────────────────────────────────────────────────────────────────

# The links a stored track was made from. A different value means that the
# trail was edited since, so the track has to be fetched again.
_LINKS = "COALESCE(trails.gpx_url, '') || ' ' || COALESCE(trails.url, '')"


class TrackStore:
    def __init__(self, db_path: Path):
        self._db_path = db_path

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        with closing(sqlite3.connect(self._db_path)) as conn, conn:
            conn.row_factory = sqlite3.Row
            yield conn

    def init_schema(self) -> None:
        with self._connect() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS trail_tracks (
                  trail_id INTEGER PRIMARY KEY,
                  gpx BLOB,
                  segments TEXT,
                  start_lat REAL,
                  start_lon REAL,
                  uploaded INTEGER NOT NULL DEFAULT 0,
                  source_url TEXT,
                  links TEXT NOT NULL,
                  error TEXT,
                  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                  failed_at TEXT,
                  FOREIGN KEY(trail_id) REFERENCES trails(id) ON DELETE CASCADE
                )
                """
            )

    def starts(self) -> list[dict]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT trail_id, start_lat AS lat, start_lon AS lon FROM trail_tracks "
                "JOIN trails ON trails.id = trail_id WHERE segments IS NOT NULL"
            ).fetchall()
        return [dict(row) for row in rows]

    def lines(self) -> list[dict]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT trail_id, segments FROM trail_tracks JOIN trails ON trails.id = trail_id WHERE segments IS NOT NULL"
            ).fetchall()
        return [{"trail_id": row["trail_id"], "segments": _outline(row["segments"])} for row in rows]

    def get(self, trail_id: int) -> dict:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT trail_id, segments, uploaded, source_url, error, trail_tracks.updated_at, "
                "trails.gpx_url, trails.url, distance_km, elevation_gain_m, elevation_loss_m, "
                f"trail_tracks.links = {_LINKS} AS current "
                "FROM trails LEFT JOIN trail_tracks ON trail_id = trails.id WHERE trails.id = ?",
                (trail_id,),
            ).fetchone()
        track = {
            "status": "missing", "segments": [], "uploaded": False, "source_url": None,
            "replaces_url": None, "updated_at": None, "error": None, "stats": None, "trail_stats": None, "shade": None,
        }
        if row is None:
            return track
        track["trail_stats"] = {field: row[field] for field in STAT_FIELDS}
        if row["trail_id"] is not None and (row["uploaded"] or row["current"]):
            track["error"] = row["error"]
            track["uploaded"] = bool(row["uploaded"])
            track["source_url"] = row["source_url"]
            track["updated_at"] = row["updated_at"]
            if not row["error"] and row["source_url"] and row["gpx_url"] and row["source_url"] != row["gpx_url"]:
                track["replaces_url"] = row["gpx_url"]  # did not work, the page's link did
            track["segments"] = json.loads(row["segments"] or "[]")
            track["status"] = "ready" if track["segments"] else "error"
            if track["segments"]:
                track["stats"] = track_stats(track["segments"])
                track["shade"] = self._get_shade(trail_id)
        elif row["gpx_url"] or row["url"]:
            track["status"] = "pending"
        return track

    def _get_shade(self, trail_id: int) -> dict:
        """Shade per piece of STEP_M metres; without pieces it is not analysed yet or failed."""
        with self._connect() as conn:
            row = conn.execute(
                "SELECT shade_pct, pieces, error FROM trail_shade WHERE trail_id = ?", (trail_id,)
            ).fetchone()
        return {
            "pct": row["shade_pct"] if row else None,
            "pieces": json.loads(row["pieces"]) if row and row["pieces"] else None,
            "piece_m": STEP_M,
            "error": row["error"] if row else None,
        }

    def get_gpx(self, trail_id: int) -> bytes | None:
        """Return the original GPX file."""
        with self._connect() as conn:
            row = conn.execute("SELECT gpx FROM trail_tracks WHERE trail_id = ?", (trail_id,)).fetchone()
        return row["gpx"] if row else None

    def pending(self) -> list[int]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT trails.id FROM trails LEFT JOIN trail_tracks ON trail_id = trails.id "
                "WHERE (COALESCE(trails.gpx_url, '') != '' OR COALESCE(trails.url, '') != '') "
                f"AND (trail_id IS NULL OR (uploaded = 0 AND (links != {_LINKS} "
                "OR (error IS NOT NULL AND failed_at < datetime('now', ?))))) "
                "ORDER BY trails.id",
                (RETRY_FAILED_AFTER,),
            ).fetchall()
        return [int(row[0]) for row in rows]

    def fetch(self, trail_id: int, *, replace_upload: bool = False) -> str | None:
        """Download the trail's track and store it. Return the error if that failed.

        A link found on the trail's page is saved as its GPX URL if it has none.
        """
        with self._connect() as conn:
            trail = conn.execute(
                f"SELECT gpx_url, url, {_LINKS} AS links FROM trails WHERE id = ?", (trail_id,)
            ).fetchone()
        if trail is None:
            return None
        links = trail["links"]
        gpx, source_url, error = None, None, None
        try:
            gpx, source_url = fetch_track(trail["gpx_url"], trail["url"])
        except TrackError as exc:
            error = str(exc)
        if source_url and not trail["gpx_url"]:
            with self._connect() as conn:
                # Skipped if the trail was edited during the download
                saved = conn.execute(
                    f"UPDATE trails SET gpx_url = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND {_LINKS} = ?",
                    (source_url, trail_id, links),
                ).rowcount
            if saved:
                links = f"{source_url} {trail['url'] or ''}"
        if gpx is None:
            self._save_failure(trail_id, links, error)
        else:
            self._save(trail_id, gpx, links=links, source_url=source_url, replace_upload=replace_upload)
        return error

    def upload(self, trail_id: int, data: bytes) -> None:
        """Store an uploaded GPX file. Raises TrackError if it holds no track."""
        self._save(trail_id, data, links="", uploaded=True, replace_upload=True)

    def delete(self, trail_id: int) -> None:
        with self._connect() as conn:
            conn.execute("DELETE FROM trail_tracks WHERE trail_id = ?", (trail_id,))

    def _save(
        self,
        trail_id: int,
        gpx: bytes,
        *,
        links: str,
        source_url: str | None = None,
        uploaded: bool = False,
        replace_upload: bool = False,
    ) -> None:
        segments = parse_gpx(gpx)
        start = segments[0][0]
        with self._connect() as conn:
            before = conn.execute("SELECT segments FROM trail_tracks WHERE trail_id = ?", (trail_id,)).fetchone()
            stored = conn.execute(
                """
                INSERT INTO trail_tracks
                  (trail_id, gpx, segments, start_lat, start_lon, uploaded, source_url, links)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(trail_id) DO UPDATE SET
                  gpx=excluded.gpx, segments=excluded.segments, start_lat=excluded.start_lat, start_lon=excluded.start_lon,
                  uploaded=excluded.uploaded, source_url=excluded.source_url, links=excluded.links,
                  error=NULL, failed_at=NULL, updated_at=CURRENT_TIMESTAMP
                WHERE trail_tracks.uploaded = 0 OR ?
                """,
                (
                    trail_id, gpx, json.dumps(segments), start[0], start[1],
                    int(uploaded), source_url, links, int(replace_upload),
                ),
            ).rowcount
            if stored and before and before["segments"] != json.dumps(segments):
                conn.execute("DELETE FROM trail_shade WHERE trail_id = ?", (trail_id,))
            if stored:
                # Only fills gaps: existing values may be the user's own.
                conn.execute(
                    f"UPDATE trails SET {', '.join(f'{f} = COALESCE({f}, :{f})' for f in STAT_FIELDS)} WHERE id = :id",
                    {**track_stats(segments), "id": trail_id},
                )

    def _save_failure(self, trail_id: int, links: str, error: str | None) -> None:
        with self._connect() as conn:
            # Keeps a stored track. If it already came from these links, the
            # failure is not recorded either, so it is not fetched again later.
            conn.execute(
                """
                INSERT INTO trail_tracks (trail_id, links, error, failed_at)
                VALUES (?, ?, ?, CURRENT_TIMESTAMP)
                ON CONFLICT(trail_id) DO UPDATE SET
                  links=excluded.links, error=excluded.error, failed_at=excluded.failed_at
                WHERE trail_tracks.uploaded = 0
                  AND (trail_tracks.error IS NOT NULL OR trail_tracks.links != excluded.links)
                """,
                (trail_id, links, error),
            )


    def next_without_shade(self) -> int | None:
        """The trail to analyse next: the one whose track is the newest."""
        with self._connect() as conn:
            row = conn.execute(
                "SELECT trail_tracks.trail_id FROM trail_tracks JOIN trails ON trails.id = trail_tracks.trail_id "
                "LEFT JOIN trail_shade ON trail_shade.trail_id = trail_tracks.trail_id "
                "WHERE segments IS NOT NULL AND (trail_shade.trail_id IS NULL OR version != ? "
                "OR (trail_shade.error IS NOT NULL AND trail_shade.updated_at < datetime('now', ?))) "
                "ORDER BY trail_tracks.updated_at DESC, trail_tracks.trail_id LIMIT 1",
                (SHADE_VERSION, RETRY_FAILED_AFTER),
            ).fetchone()
        return int(row[0]) if row else None

    def update_shade(self, trail_id: int) -> None:
        """Analyse the shade on the trail's track and store it, or store why that failed."""
        with self._connect() as conn:
            row = conn.execute("SELECT segments FROM trail_tracks WHERE trail_id = ?", (trail_id,)).fetchone()
        if row is None or row["segments"] is None:
            return
        pct, pieces, error = None, None, None
        try:
            pieces = analyse_shade(json.loads(row["segments"]))
            values = [value for line in pieces for value in line]
            pct = round(sum(values) / len(values))
        except ShadeError as exc:
            error = str(exc)
        except Exception:
            # Stored as well, or the same track would be tried again and again
            logger.exception("Could not analyse the shade of trail %d", trail_id)
            error = "The analysis failed"
        with self._connect() as conn:
            # Not stored if the track was replaced during the analysis
            conn.execute(
                "INSERT OR REPLACE INTO trail_shade (trail_id, shade_pct, pieces, version, error) "
                "SELECT trail_id, ?, ?, ?, ? FROM trail_tracks WHERE trail_id = ? AND segments = ?",
                (pct, json.dumps(pieces) if pieces else None, SHADE_VERSION, error, trail_id, row["segments"]),
            )


# ── Background sync ───────────────────────────────────────────────────────────


class TrackSync:
    """Fetches missing tracks and analyses new ones in a thread.

    It polls because trails can also be changed through the MCP tools.
    """

    def __init__(self, store: TrackStore, *, interval_s: float = 60, pause_s: float = 1):
        self._store = store
        self._interval_s = interval_s
        self._pause_s = pause_s
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, name="track-sync", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()

    def _run(self) -> None:
        while not self._stop.is_set():
            try:
                self._sync_pending()
                # One at a time, so that new tracks do not wait for a long queue
                trail_id = self._store.next_without_shade()
                if trail_id is not None:
                    self._store.update_shade(trail_id)
                    continue
            except Exception:
                logger.exception("Track sync failed")
            self._stop.wait(self._interval_s)

    def _sync_pending(self) -> None:
        trail_ids = self._store.pending()
        if trail_ids:
            logger.info("Fetching GPX tracks for %d trails", len(trail_ids))
        for trail_id in trail_ids:
            if self._stop.is_set():
                return
            try:
                self._store.fetch(trail_id)
            except Exception:
                logger.exception("Could not fetch the track of trail %d", trail_id)
            self._stop.wait(self._pause_s)
