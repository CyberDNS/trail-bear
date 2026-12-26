import sqlite3

import pytest
from fastapi.testclient import TestClient

from mcp_servers.trails.api import make_api
from mcp_servers.trails.repository import SQLiteTrailsRepository
from mcp_servers.trails.tracks import TrackStore


@pytest.fixture
def client(tmp_path):
    repo = SQLiteTrailsRepository(tmp_path / "trails.db")
    repo.init_schema()
    store = TrackStore(repo.db_path)
    store.init_schema()
    return TestClient(make_api(repo, store))


def add(client, name, *tags):
    return client.post("/api/trails", json={"name": name, "tags": tags}).json()


def names(client, **params):
    return [t["name"] for t in client.get("/api/trails", params=params).json()["items"]]


def tags(client):
    return {t["tag"]: t["count"] for t in client.get("/api/tags").json()["items"]}


def test_filter_needs_all_tags(client):
    add(client, "Aa", "Loop", "River")
    add(client, "Bb", "Loop")
    add(client, "Cc")
    assert names(client) == ["Aa", "Bb", "Cc"]
    assert names(client, tags=["loop"]) == ["Aa", "Bb"]
    assert names(client, tags=["Loop", "RIVER"]) == ["Aa"]
    assert tags(client) == {"Loop": 2, "River": 1}


def test_spelling_follows_the_existing_tag(client):
    add(client, "Aa", "Auto-Pédestre")
    trail = add(client, "Bb", " auto-pedestre ", "AUTO-PÉDESTRE", "with   kids", "", ",")
    assert trail["tags"] == ["Auto-Pédestre", "with kids"]


def test_edit(client):
    trail = add(client, "Aa", "one", "two", "three")
    url = f"/api/trails/{trail['id']}"
    assert client.patch(url, json={"tags": ["three", "four", "one"]}).json()["tags"] == ["one", "three", "four"]
    assert client.patch(url, json={"distance_km": 5}).json()["tags"] == ["one", "three", "four"]
    assert client.patch(url, json={"tags": []}).json()["tags"] == []
    assert tags(client) == {}
    assert client.patch(url, json={"tags": ["x" * 41]}).status_code == 409


def test_rename_and_merge(client):
    add(client, "Aa", "kid", "kids")
    add(client, "Bb", "kid")
    assert client.post("/api/tags/rename", json={"old": "kid", "new": "Kids"}).json() == {"trails": 2}
    assert tags(client) == {"Kids": 2}
    client.post("/api/tags/rename", json={"old": "kids", "new": "KIDS"})
    assert tags(client) == {"KIDS": 2}
    assert client.post("/api/tags/rename", json={"old": "nope", "new": "x"}).status_code == 422


def test_deleting_a_trail_removes_its_tags(client):
    trail = add(client, "Aa", "one")
    client.delete(f"/api/trails/{trail['id']}")
    assert tags(client) == {}


def test_types_of_old_databases_become_tags_once(tmp_path):
    path = tmp_path / "old.db"
    repo = SQLiteTrailsRepository(path)
    repo.init_schema()
    for name in ("Aa", "Bb", "Cc"):
        repo.add_trail({"name": name})
    with sqlite3.connect(path) as conn:  # back to how it was
        conn.execute("DROP TABLE trail_tags")
        conn.execute("ALTER TABLE trails ADD COLUMN trail_type TEXT")
        conn.execute("UPDATE trails SET trail_type = 'Ehemalige Traumschleife' WHERE name = 'Aa'")
        conn.execute("UPDATE trails SET trail_type = 'Other' WHERE name = 'Bb'")
    repo.init_schema()
    assert repo.get_trail_by_name("Aa").tags == ["Ehemalige Traumschleife"]
    assert repo.list_tags() == [{"tag": "Ehemalige Traumschleife", "count": 1}]
    repo.update_trail(trail_name="Aa", activity_type=None, updates={"tags": []})
    repo.init_schema()
    assert repo.list_tags() == []
