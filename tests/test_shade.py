import numpy as np
import pytest
import rasterio
from rasterio.transform import from_origin

from mcp_servers.trails import shade, tracks
from mcp_servers.trails.repository import SQLiteTrailsRepository
from mcp_servers.trails.shade import ShadeError, analyse_shade
from mcp_servers.trails.tracks import TrackStore

LAT, LON = 49.6, 6.5
M = 1 / 111_195  # a metre in degrees of latitude
# 400 m from south to north
SEGMENT = [[LAT, LON, None], [LAT + 400 * M, LON, None]]
GPX = f'<gpx><trk><trkseg><trkpt lat="{LAT}" lon="{LON}"/><trkpt lat="{LAT + 400 * M}" lon="{LON}"/></trkseg></trk></gpx>'.encode()


@pytest.fixture
def tree_map(tmp_path, monkeypatch):
    """A tree height map around the segment. Returns a function that writes it."""
    x0, y0 = shade._mercator(LAT, LON)
    stretch = 1 / np.cos(np.radians(LAT))

    def write(paint):
        # 1000 x 1000 real metres; the segment starts at column 500, row 700
        heights = np.zeros((1000, 1000), dtype="uint8")
        paint(heights)
        with rasterio.open(
            tmp_path / "map.tif", "w", driver="GTiff", width=1000, height=1000, count=1, dtype="uint8",
            crs="EPSG:3857", transform=from_origin(x0 - 500 * stretch, y0 + 700 * stretch, stretch, stretch),
        ) as target:
            target.write(heights, 1)

    monkeypatch.setattr(shade, "_TILE_URL", str(tmp_path / "map.tif"))
    return write


def test_open_field_and_forest(tree_map):
    tree_map(lambda h: None)
    assert analyse_shade([SEGMENT]) == [[0] * 20]
    tree_map(lambda h: h.fill(20))
    assert analyse_shade([SEGMENT]) == [[100] * 20]


def test_forest_on_the_northern_half(tree_map):
    tree_map(lambda h: h.__setitem__(slice(0, 500), 20))
    [pieces] = analyse_shade([SEGMENT])
    assert pieces[:9] == [0] * 9
    assert pieces[11:] == [100] * 9


def test_only_trees_towards_the_sun_cast_shade(tree_map):
    # A path from west to east with a row of trees 8 m beside it
    path = [[LAT, LON, None], [LAT, LON + 400 * M / np.cos(np.radians(LAT)), None]]
    tree_map(lambda h: h.__setitem__(slice(708, 712), 25))  # south
    assert min(analyse_shade([path])[0]) > 80
    tree_map(lambda h: h.__setitem__(slice(688, 692), 25))  # north
    assert max(analyse_shade([path])[0]) == 0
    tree_map(lambda h: h.__setitem__(slice(708, 712), 5))  # south, but too low to reach the path
    assert max(analyse_shade([path])[0]) < 20


def test_unreadable_map(monkeypatch, tmp_path):
    monkeypatch.setattr(shade, "_TILE_URL", str(tmp_path / "missing.tif"))
    with pytest.raises(ShadeError):
        analyse_shade([SEGMENT])


def test_store_filter_and_invalidate(tmp_path, monkeypatch):
    repo = SQLiteTrailsRepository(tmp_path / "trails.db")
    repo.init_schema()
    store = TrackStore(repo.db_path)
    store.init_schema()
    ids = [repo.add_trail({"name": name}).id for name in ("Sunny", "Shady")]
    assert store.next_without_shade() is None

    for trail_id, pct in zip(ids, (10, 90)):
        store.upload(trail_id, GPX)
        assert store.get(trail_id)["shade"]["pieces"] is None
        monkeypatch.setattr(tracks, "analyse_shade", lambda segments, pct=pct: [[pct] * 20])
        assert store.next_without_shade() == trail_id
        store.update_shade(trail_id)
        assert store.get(trail_id)["shade"]["pct"] == pct
    assert store.next_without_shade() is None

    def names(**filters):
        defaults = dict.fromkeys(
            "activity_type only_hiked rated sort_by search date_from date_to min_length_km max_length_km "
            "min_hike_duration_min max_hike_duration_min min_ascend_m max_ascend_m min_drive_duration_min "
            "max_drive_duration_min trail_type".split()
        )
        return [t.name for t in repo.list_trails(limit=10, offset=0, **{**defaults, **filters})]

    assert names(sort_by="shade") == ["Shady", "Sunny"]
    assert names(sort_by="shade_asc") == ["Sunny", "Shady"]
    assert names(min_shade_pct=50) == ["Shady"]
    assert names(max_shade_pct=50) == ["Sunny"]
    assert names(min_shade_pct=10, max_shade_pct=90) == ["Shady", "Sunny"]
    assert names(min_shade_pct=20, max_shade_pct=80) == []
    assert repo.get_trail_by_name("Shady").shade_pct == 90

    store.upload(ids[0], GPX)  # the same track keeps its result
    assert store.next_without_shade() is None
    store.upload(ids[0], GPX.replace(b"6.5", b"6.6"))
    assert store.next_without_shade() == ids[0]

    def replaced_meanwhile(segments):
        store.upload(ids[0], GPX.replace(b"6.5", b"6.7"))
        return [[50] * 20]

    monkeypatch.setattr(tracks, "analyse_shade", replaced_meanwhile)
    store.update_shade(ids[0])
    assert store.get(ids[0])["shade"]["pct"] is None

    def broken(segments):
        raise RuntimeError

    monkeypatch.setattr(tracks, "analyse_shade", broken)
    store.update_shade(ids[0])
    assert store.get(ids[0])["shade"]["error"]
    assert store.next_without_shade() is None  # until the daily retry
