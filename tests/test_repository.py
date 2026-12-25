from mcp_servers.trails.repository import SQLiteTrailsRepository


def test_deleting_removes_hikes_and_impressions(tmp_path):
    repo = SQLiteTrailsRepository(tmp_path / "trails.db")
    repo.init_schema()
    trail_id = repo.add_trail({"name": "Trail"}).id
    hikes = [repo.record_execution(trail_name="Trail", executed_on=f"2026-05-0{day}") for day in (1, 2)]
    for hike, rating in zip(hikes, (3, 5)):
        repo.add_impression(execution_id=hike.id, overall_rating=rating, notes=None, weather=None, difficulty=None)

    repo.delete_execution(execution_id=hikes[0].id)
    assert repo.get_stats().ratings == [5]

    repo.delete_trail(trail_id)
    stats = repo.get_stats()
    assert (stats.total, stats.hiked, stats.ratings) == (0, 0, [])


def test_import_keeps_values_that_are_missing_in_the_file(tmp_path):
    repo = SQLiteTrailsRepository(tmp_path / "trails.db")
    repo.init_schema()
    repo.add_trail({"name": "Trail", "distance_km": 5, "drive_time_min": 40})
    repo.upsert_trail({"name": "Trail", "distance_km": 6})
    trail = repo.get_trail_by_name("Trail")
    assert (trail.distance_km, trail.drive_time_min) == (6, 40)
