import pytest
from fastapi.testclient import TestClient

from mcp_servers.trails import tracks
from mcp_servers.trails.api import make_api
from mcp_servers.trails.repository import SQLiteTrailsRepository
from mcp_servers.trails.tracks import TrackError, TrackStore, find_gpx_link, parse_gpx, track_stats

GPX = b"""<?xml version="1.0"?><gpx xmlns="http://www.topografix.com/GPX/1/1"><trk><trkseg>
<trkpt lat="49.5" lon="6.5"><ele>200</ele></trkpt><trkpt lat="49.6" lon="6.6"/></trkseg></trk></gpx>"""
SEGMENTS = [[[49.5, 6.5, 200.0], [49.6, 6.6, None]]]


@pytest.fixture
def repo(tmp_path):
    repo = SQLiteTrailsRepository(tmp_path / "trails.db")
    repo.init_schema()
    return repo


@pytest.fixture
def store(repo):
    store = TrackStore(repo.db_path)
    store.init_schema()
    return store


@pytest.fixture
def web(monkeypatch):
    """Fake internet: URL -> body. Unknown URLs fail."""
    pages: dict[str, bytes] = {}

    def download(url):
        if url not in pages:
            raise TrackError("The server answered with HTTP 404")
        return pages[url], url

    monkeypatch.setattr(tracks, "_download", download)
    return pages


def add(repo, **fields):
    return repo.add_trail({"name": "Trail", **fields}).id


def test_parse_track_and_route():
    assert parse_gpx(GPX) == SEGMENTS
    route = GPX.replace(b"<trkseg>", b"").replace(b"</trkseg>", b"").replace(b"trkpt", b"rtept").replace(b"trk>", b"rte>")
    assert parse_gpx(route) == SEGMENTS


@pytest.mark.parametrize("data", [b"", b"<html>", b"<gpx/>", b"<!DOCTYPE gpx><gpx/>", GPX.replace(b"49.", b"149.")])
def test_parse_rejects(data):
    with pytest.raises(TrackError):
        parse_gpx(data)


def test_track_stats():
    def seg(*elevations):  # points 0.01 degrees of latitude (1.112 km) apart
        return [[49 + i / 100, 6.5, ele] for i, ele in enumerate(elevations)]

    assert track_stats([seg(100, 150, 120)]) == {"distance_km": 2.224, "elevation_gain_m": 50, "elevation_loss_m": 30}
    assert track_stats([seg(100, 100.4, 100, 100.4, 101)])["elevation_gain_m"] == 1  # jitter
    assert track_stats([seg(100, 110), seg(500, 510)])["elevation_gain_m"] == 20  # gap between segments
    assert track_stats([seg(None, None)]) == {"distance_km": 1.112, "elevation_gain_m": None, "elevation_loss_m": None}


def test_outline_keeps_the_shape(repo, store):
    # 20 points straight north, then 20 east: only the ends and the corner matter
    points = [(49 + i / 1000, 6.5) for i in range(20)] + [(49.019, 6.5 + i / 1000) for i in range(1, 21)]
    data = "".join(f'<trkpt lat="{lat}" lon="{lon}"/>' for lat, lon in points)
    trail_id = add(repo)
    store.upload(trail_id, f"<gpx><trk><trkseg>{data}</trkseg></trk></gpx>".encode())
    assert store.lines() == [{"trail_id": trail_id, "segments": [[[49.0, 6.5], [49.019, 6.5], [49.019, 6.52]]]}]


def test_track_fills_only_empty_trail_fields(repo, store):
    trail_id = add(repo, elevation_gain_m=999)
    data = GPX.replace(b'lon="6.6"/>', b'lon="6.6"><ele>250</ele></trkpt>')
    store.upload(trail_id, data)
    trail = repo.get_trail_by_id(trail_id)
    assert trail.distance_km == pytest.approx(13.26, abs=0.05)
    assert (trail.elevation_gain_m, trail.elevation_loss_m) == (999, 0)
    track = store.get(trail_id)
    assert track["stats"]["elevation_gain_m"] == 50
    assert track["trail_stats"]["elevation_gain_m"] == 999


def test_find_gpx_link():
    assert find_gpx_link(r'{"u":"https:\/\/x.org\/a.gpx","k":"https:\/\/x.org\/a.kml"}', "https://y.org") == "https://x.org/a.gpx"
    assert find_gpx_link('<a href="/dl/a.gpx">', "https://y.org/tour/1") == "https://y.org/dl/a.gpx"
    assert find_gpx_link("https://x.org/a.gpx https://x.org/b.gpx", "https://y.org") is None  # ambiguous


@pytest.mark.parametrize("url", ["http://127.0.0.1/a.gpx", "http://192.168.1.1/a.gpx", "http://[::1]/a.gpx", "file:///etc/passwd"])
def test_internal_addresses_are_refused(url):
    with pytest.raises(TrackError):
        tracks._download(url)


def test_fetch_stores_start_point(repo, store, web):
    trail_id = add(repo, gpx_url="https://x.org/a.gpx")
    assert store.pending() == [trail_id]
    assert store.get(trail_id)["status"] == "pending"
    web["https://x.org/a.gpx"] = GPX
    assert store.fetch(trail_id) is None
    assert store.pending() == []
    assert store.get(trail_id)["segments"] == SEGMENTS
    assert store.starts() == [{"trail_id": trail_id, "lat": 49.5, "lon": 6.5}]


def test_dead_link_falls_back_to_trail_page(repo, store, web):
    trail_id = add(repo, gpx_url="https://x.org/dead.gpx", url="https://x.org/tour")
    web["https://x.org/tour"] = b'<a href="new.gpx">'
    web["https://x.org/new.gpx"] = GPX
    assert store.fetch(trail_id) is None
    track = store.get(trail_id)
    assert track["source_url"] == "https://x.org/new.gpx"
    assert track["replaces_url"] == "https://x.org/dead.gpx"
    assert repo.get_trail_by_id(trail_id).gpx_url == "https://x.org/dead.gpx"  # the user decides


def test_link_found_on_page_is_saved(repo, store, web):
    trail_id = add(repo, url="https://x.org/tour")
    web["https://x.org/tour"] = b'<a href="new.gpx">'
    web["https://x.org/new.gpx"] = GPX
    assert store.fetch(trail_id) is None
    assert repo.get_trail_by_id(trail_id).gpx_url == "https://x.org/new.gpx"
    assert store.pending() == []
    assert store.get(trail_id)["status"] == "ready"
    assert store.get(trail_id)["replaces_url"] is None


def test_original_file_is_kept(repo, store):
    trail_id = add(repo, name="Köhlerpfad / 1")
    client = TestClient(make_api(repo, store))
    assert client.get(f"/api/trails/{trail_id}/track.gpx").status_code == 404
    assert client.put(f"/api/trails/{trail_id}/track", content=b"nonsense").status_code == 422
    assert client.put(f"/api/trails/{trail_id}/track", content=GPX).json()["uploaded"]
    response = client.get(f"/api/trails/{trail_id}/track.gpx")
    assert response.content == GPX
    assert "K%C3%B6hlerpfad%20%2F%201.gpx" in response.headers["content-disposition"]


def test_failure_waits_a_day_but_changed_link_does_not(repo, store, web):
    trail_id = add(repo, gpx_url="https://x.org/dead.gpx")
    assert "404" in store.fetch(trail_id)
    assert store.get(trail_id)["status"] == "error"
    assert store.pending() == []
    with store._connect() as conn:
        conn.execute("UPDATE trail_tracks SET failed_at = datetime('now', '-2 days')")
    assert store.pending() == [trail_id]
    store.fetch(trail_id)
    assert store.pending() == []
    repo.update_trail(trail_name="Trail", activity_type=None, updates={"gpx_url": "https://x.org/a.gpx"})
    assert store.pending() == [trail_id]


def test_failed_refresh_keeps_track(repo, store, web):
    trail_id = add(repo, gpx_url="https://x.org/a.gpx")
    web["https://x.org/a.gpx"] = GPX
    store.fetch(trail_id)
    web.clear()
    assert store.fetch(trail_id)
    assert store.get(trail_id)["segments"] == SEGMENTS


def test_changed_link_that_fails_keeps_track(repo, store, web):
    trail_id = add(repo, gpx_url="https://x.org/a.gpx")
    web["https://x.org/a.gpx"] = GPX
    store.fetch(trail_id)
    repo.update_trail(trail_name="Trail", activity_type=None, updates={"gpx_url": "https://x.org/dead.gpx"})
    assert store.pending() == [trail_id]
    assert store.fetch(trail_id)
    track = store.get(trail_id)
    assert (track["status"], track["segments"]) == ("ready", SEGMENTS)
    assert "404" in track["error"]
    assert track["replaces_url"] is None
    assert store.pending() == []  # until the daily retry


def test_upload_wins_until_replaced_explicitly(repo, store, web):
    trail_id = add(repo, gpx_url="https://x.org/a.gpx")
    store.upload(trail_id, GPX)
    assert store.pending() == []
    store.fetch(trail_id, replace_upload=True)  # dead link: keeps the upload
    web["https://x.org/a.gpx"] = GPX
    store.fetch(trail_id)
    assert store.get(trail_id)["uploaded"]
    store.fetch(trail_id, replace_upload=True)
    assert not store.get(trail_id)["uploaded"]


def test_trail_without_links_is_missing(repo, store):
    trail_id = add(repo)
    assert store.pending() == []
    assert store.get(trail_id)["status"] == "missing"
