import asyncio
import importlib
import json

import pytest


@pytest.fixture
def server(tmp_path, monkeypatch):
    monkeypatch.setenv("TRAILS_DB_URL", f"sqlite:///{tmp_path / 'trails.db'}")
    from mcp_servers.trails import mcp

    module = importlib.reload(mcp)
    module.repo.add_trail({"name": "3-Maare & Runde"})
    return module


def upload(server, content, **params):
    params = server.UploadTrailGpxInput(**{"trail_name": "3-Maare & Runde", "gpx_content": content, **params})
    return asyncio.run(server.upload_trail_gpx(params))


def test_upload_lines(server):
    result = json.loads(upload(server, "50.17,6.85,400\n\n50.18, 6.85, 450\n50.18,6.86,430\n"))
    assert result["track"]["points"] == 3
    assert result["track"]["elevation_gain_m"] == 50
    trail = server.repo.get_trail_by_name("3-Maare & Runde")
    assert trail.elevation_gain_m == 50
    assert trail.gpx_url is None
    gpx = server._store.get_gpx(trail.id).decode()
    assert "<name>3-Maare &amp; Runde</name>" in gpx
    assert server._store.pending() == []


def test_upload_gpx_and_replace(server):
    gpx = '<gpx><trk><trkseg><trkpt lat="50" lon="6"/><trkpt lat="50.1" lon="6"/></trkseg></trk></gpx>'
    assert json.loads(upload(server, gpx))["ok"]
    assert "already has a track" in upload(server, "50,6\n50.2,6")
    assert json.loads(upload(server, "50,6\n50.2,6", replace=True))["track"]["distance_km"] > 20


@pytest.mark.parametrize("content", ["50,6\nabc", "50,6", "95,6\n50,6", "50 6\n50 7", "<gpx/>", "50,6,1,2\n50,6"])
def test_upload_rejects(server, content):
    assert upload(server, content).startswith("Error")
    assert server._track_summary(1)["status"] == "missing"


def test_unknown_trail(server):
    assert "trail not found" in upload(server, "50,6\n50.1,6", trail_name="Nope")
