"""Tags of trails. They are free text and exist as long as a trail uses them."""

from __future__ import annotations

import sqlite3
import unicodedata

MAX_LENGTH = 40


def clean_tag(tag: str) -> str:
    tag = " ".join(tag.replace(",", " ").split())
    if len(tag) > MAX_LENGTH:
        raise ValueError(f"A tag can have at most {MAX_LENGTH} characters: {tag[:MAX_LENGTH]}…")
    return tag


def tag_key(tag: str) -> str:
    """The same for spellings that differ only in case or accents."""
    decomposed = unicodedata.normalize("NFKD", clean_tag(tag).casefold())
    return "".join(c for c in decomposed if not unicodedata.combining(c))


def create_table(conn: sqlite3.Connection) -> None:
    """Create the table. The single type that trails had before becomes their first tag."""
    if conn.execute("SELECT 1 FROM sqlite_master WHERE name = 'trail_tags'").fetchone():
        return
    conn.execute(
        """
        CREATE TABLE trail_tags (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          trail_id INTEGER NOT NULL,
          tag TEXT NOT NULL,
          key TEXT NOT NULL,
          UNIQUE(trail_id, key),
          FOREIGN KEY(trail_id) REFERENCES trails(id) ON DELETE CASCADE
        )
        """
    )
    conn.execute("CREATE INDEX idx_trail_tags_key ON trail_tags(key)")
    if any(column[1] == "trail_type" for column in conn.execute("PRAGMA table_info(trails)")):
        rows = conn.execute("SELECT id, trail_type FROM trails WHERE TRIM(COALESCE(trail_type, '')) != ''").fetchall()
        for trail_id, trail_type in rows:
            if trail_type.strip().lower() != "other":
                add_tags(conn, trail_id, [trail_type[:MAX_LENGTH]])


def add_tags(conn: sqlite3.Connection, trail_id: int, tags: list[str]) -> None:
    for tag in map(clean_tag, tags):
        key = tag_key(tag)
        if not key:
            continue
        # Other trails decide how a tag is written
        known = conn.execute("SELECT tag FROM trail_tags WHERE key = ? LIMIT 1", (key,)).fetchone()
        conn.execute(
            "INSERT OR IGNORE INTO trail_tags (trail_id, tag, key) VALUES (?, ?, ?)",
            (trail_id, known[0] if known else tag, key),
        )


def set_tags(conn: sqlite3.Connection, trail_id: int, tags: list[str]) -> None:
    keep = [tag_key(tag) for tag in tags]
    marks = ",".join("?" * len(keep))
    conn.execute(f"DELETE FROM trail_tags WHERE trail_id = ? AND key NOT IN ({marks})", (trail_id, *keep))
    add_tags(conn, trail_id, tags)


def list_tags(conn: sqlite3.Connection) -> list[dict]:
    rows = conn.execute(
        "SELECT MIN(tag), COUNT(*) FROM trail_tags JOIN trails ON trails.id = trail_id "
        "GROUP BY key ORDER BY COUNT(*) DESC, key"
    ).fetchall()
    return [{"tag": tag, "count": count} for tag, count in rows]


def rename_tag(conn: sqlite3.Connection, old: str, new: str) -> int:
    """Rename a tag on all trails, or merge it into another. Return the number of trails."""
    old_key, new = tag_key(old), clean_tag(new)
    if not new:
        raise ValueError("The new tag is empty")
    trails = [row[0] for row in conn.execute("SELECT trail_id FROM trail_tags WHERE key = ?", (old_key,))]
    if not trails:
        raise ValueError(f"Tag not found: {old}")
    if old_key != tag_key(new):
        conn.execute(  # trails that have both
            "DELETE FROM trail_tags WHERE key = ? AND trail_id IN (SELECT trail_id FROM trail_tags WHERE key = ?)",
            (old_key, tag_key(new)),
        )
    conn.execute(
        "UPDATE trail_tags SET tag = ?, key = ? WHERE key IN (?, ?)", (new, tag_key(new), old_key, tag_key(new))
    )
    return len(trails)
