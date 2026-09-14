"""
SQLite storage layer for the activity tracker.

Design notes:
- All timestamps are stored as naive local ISO-8601 strings
  ("YYYY-MM DDTHH:MM:SS"), produced by datetime.now(). Since there's a
  single server (your laptop) and every device just talks to it, there's
  no timezone ambiguity to worry about.
- "Today" and date-range totals are never pre-computed or cached; they're
  derived from the sessions table on every request. A session that spans
  midnight is split at the day boundary when aggregating, so a timer
  started at 11:50pm and stopped at 12:10am contributes 10 minutes to
  each day.
- Activity ids are UUID strings, not autoincrement integers. This is
  required for phone/laptop sync: two devices creating activities offline
  can't safely hand out the same integer id, but a client-generated UUID
  is safe by construction. Sessions stay on local autoincrement ids
  (never compared across devices) and are de-duplicated for sync purposes
  by the natural (activity_id, start_time) pair instead — see app.py's
  /api/sync handler.
"""

import sqlite3
import secrets
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, date as date_cls
from pathlib import Path

DB_PATH = Path(__file__).parent / "tracker.db"

# A small, pleasant default palette. New activities auto-cycle through
# this unless a color is explicitly chosen.
COLOR_PALETTE = [
    "#4f8ff7", "#f76c6c", "#5ec98f", "#f7b84f", "#a06cf7",
    "#37c6c0", "#f76ca0", "#8bc34a", "#ff9a4f", "#6c7bf7",
]

# Fixed set of categories a task can be described as. Deliberately not
# user-extensible — keeps reporting-by-category simple and consistent.
CATEGORIES = ["study", "entertainment", "rest", "basic_needs"]
DEFAULT_CATEGORY = "study"

# Display metadata per category — colors reuse the same Google palette
# already used elsewhere in the UI (blue/red/green/yellow).
CATEGORY_META = {
    "study": {"label": "Study", "icon": "\U0001F4DA", "color": "#8ab4f8"},
    "entertainment": {"label": "Entertainment", "icon": "\U0001F3AE", "color": "#f28b82"},
    "rest": {"label": "Rest", "icon": "\U0001F319", "color": "#81c995"},
    "basic_needs": {"label": "Basic Needs", "icon": "\U0001F37D️", "color": "#fdd663"},
}


@contextmanager
def get_db():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def init_db():
    with get_db() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS activities (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                color TEXT NOT NULL,
                category TEXT NOT NULL DEFAULT 'study',
                archived INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sessions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                activity_id TEXT NOT NULL REFERENCES activities(id),
                start_time TEXT NOT NULL,
                end_time TEXT
            );

            CREATE INDEX IF NOT EXISTS idx_sessions_activity
                ON sessions(activity_id);
            CREATE INDEX IF NOT EXISTS idx_sessions_start
                ON sessions(start_time);

            CREATE TABLE IF NOT EXISTS auth_sessions (
                token TEXT PRIMARY KEY,
                expires_at TEXT NOT NULL
            );
            """
        )
    _migrate_integer_activity_ids()
    _ensure_session_dedup_index()
    _add_category_column_if_missing()


def _add_category_column_if_missing():
    """Older databases predate task categories. Existing activities all
    default to 'study' — an arbitrary but harmless placeholder; re-tag
    them from the Activities tab whenever's convenient."""
    with get_db() as conn:
        cols = {row["name"] for row in conn.execute("PRAGMA table_info(activities)")}
        if "category" not in cols:
            conn.execute(f"ALTER TABLE activities ADD COLUMN category TEXT NOT NULL DEFAULT '{DEFAULT_CATEGORY}'")


def _ensure_session_dedup_index():
    """Enforce the (activity_id, start_time) uniqueness that sync relies
    on for de-duplication. Guarded because a pre-existing database could
    in principle already contain a duplicate pair (e.g. from manual
    testing) — in that unlikely case we skip the unique constraint rather
    than fail startup, and sync falls back to its own explicit check."""
    with get_db() as conn:
        try:
            conn.execute(
                "CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_dedup "
                "ON sessions(activity_id, start_time)"
            )
        except sqlite3.IntegrityError:
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_sessions_dedup "
                "ON sessions(activity_id, start_time)"
            )


def _is_uuid(value) -> bool:
    return isinstance(value, str) and len(value) == 36 and value.count("-") == 4


def _migrate_integer_activity_ids():
    """One-time migration: older databases declared `activities.id` as
    INTEGER PRIMARY KEY (an autoincrement rowid alias). Sync needs
    globally-unique ids, so activities move to UUID strings instead.

    This can't be done with a plain UPDATE: INTEGER PRIMARY KEY is
    SQLite's one genuinely-enforced type (it's a rowid alias) and
    rejects non-integer values outright, unlike ordinary columns which
    just loosely coerce. So the table itself has to be rebuilt with a
    TEXT primary key. `sessions.activity_id` is an ordinary column, so
    it accepts the new UUID strings via a plain UPDATE once written.

    Safe to call on every startup — a no-op once ids are already UUIDs.
    Runs with foreign_keys OFF on its own connection: dropping the old
    `activities` table is otherwise rejected outright (FK ON forbids
    dropping a table that other rows still reference, even mid-rebuild),
    and every other connection from get_db() still enforces FKs as usual.
    """
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = OFF")
    try:
        cols = {row["name"]: row for row in conn.execute("PRAGMA table_info(activities)")}
        pk_is_integer = cols["id"]["type"].upper() == "INTEGER"
        rows = conn.execute("SELECT id FROM activities").fetchall()
        already_migrated = all(_is_uuid(r["id"]) for r in rows)
        if not pk_is_integer and already_migrated:
            return

        id_map = {row["id"]: (row["id"] if _is_uuid(row["id"]) else str(uuid.uuid4())) for row in rows}

        if pk_is_integer:
            conn.execute(
                """
                CREATE TABLE activities_new (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    color TEXT NOT NULL,
                    archived INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL
                )
                """
            )
            for old_row in conn.execute("SELECT * FROM activities"):
                conn.execute(
                    "INSERT INTO activities_new (id, name, color, archived, created_at) VALUES (?, ?, ?, ?, ?)",
                    (id_map[old_row["id"]], old_row["name"], old_row["color"], old_row["archived"], old_row["created_at"]),
                )
            conn.execute("DROP TABLE activities")
            conn.execute("ALTER TABLE activities_new RENAME TO activities")
        else:
            for old_id, new_id in id_map.items():
                if old_id != new_id:
                    conn.execute("UPDATE activities SET id = ? WHERE id = ?", (new_id, old_id))

        for old_id, new_id in id_map.items():
            if old_id != new_id:
                conn.execute("UPDATE sessions SET activity_id = ? WHERE activity_id = ?", (new_id, old_id))
        conn.commit()
    finally:
        conn.close()


# ---------------------------------------------------------------- helpers

def now_iso() -> str:
    return datetime.now().isoformat(timespec="seconds")


def parse_dt(s: str) -> datetime:
    return datetime.fromisoformat(s)


def split_session_by_day(start: datetime, end: datetime):
    """Split [start, end) into per-calendar-day chunks.

    Returns a list of (date, seconds) tuples. Handles spans of more than
    one midnight, though in practice sessions rarely run that long.
    """
    if end <= start:
        return []
    chunks = []
    cur = start
    while cur < end:
        next_midnight = datetime.combine(
            cur.date() + timedelta(days=1), datetime.min.time()
        )
        chunk_end = min(end, next_midnight)
        chunks.append((cur.date(), (chunk_end - cur).total_seconds()))
        cur = chunk_end
    return chunks


# ------------------------------------------------------------- activities

def list_activities(include_archived=False):
    with get_db() as conn:
        if include_archived:
            rows = conn.execute(
                "SELECT * FROM activities ORDER BY archived, id"
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT * FROM activities WHERE archived = 0 ORDER BY id"
            ).fetchall()
        return [dict(r) for r in rows]


def get_activity(activity_id):
    with get_db() as conn:
        row = conn.execute(
            "SELECT * FROM activities WHERE id = ?", (activity_id,)
        ).fetchone()
        return dict(row) if row else None


def next_auto_color():
    with get_db() as conn:
        count = conn.execute("SELECT COUNT(*) c FROM activities").fetchone()["c"]
    return COLOR_PALETTE[count % len(COLOR_PALETTE)]


def clean_category(category):
    """Falls back to the default for anything not in the fixed set,
    rather than rejecting the request outright — a stray/old category
    value shouldn't block creating or syncing an activity."""
    return category if category in CATEGORIES else DEFAULT_CATEGORY


def create_activity(name: str, color: str = None, activity_id: str = None, created_at: str = None, category: str = None):
    """Create an activity. `activity_id`/`created_at` are only passed when
    inserting a record that originated elsewhere (sync) and must keep its
    original id/timestamp; normal creation lets both default."""
    color = color or next_auto_color()
    activity_id = activity_id or str(uuid.uuid4())
    created_at = created_at or now_iso()
    category = clean_category(category)
    with get_db() as conn:
        conn.execute(
            "INSERT INTO activities (id, name, color, category, archived, created_at) VALUES (?, ?, ?, ?, 0, ?)",
            (activity_id, name.strip(), color, category, created_at),
        )
        return activity_id


def update_activity(activity_id, name=None, color=None, archived=None, category=None):
    fields, values = [], []
    if name is not None:
        fields.append("name = ?")
        values.append(name.strip())
    if color is not None:
        fields.append("color = ?")
        values.append(color)
    if archived is not None:
        fields.append("archived = ?")
        values.append(1 if archived else 0)
    if category is not None:
        fields.append("category = ?")
        values.append(clean_category(category))
    if not fields:
        return
    values.append(activity_id)
    with get_db() as conn:
        conn.execute(f"UPDATE activities SET {', '.join(fields)} WHERE id = ?", values)


# --------------------------------------------------------------- sessions

def get_running_session():
    with get_db() as conn:
        row = conn.execute(
            "SELECT * FROM sessions WHERE end_time IS NULL ORDER BY id DESC LIMIT 1"
        ).fetchone()
        return dict(row) if row else None


def stop_running_session():
    """Stop whatever session is currently running, if any. Returns it or None."""
    running = get_running_session()
    if not running:
        return None
    with get_db() as conn:
        conn.execute(
            "UPDATE sessions SET end_time = ? WHERE id = ?",
            (now_iso(), running["id"]),
        )
    return running


def start_session(activity_id: int):
    """Stop any currently running session, then start a new one.

    Timestamps are second-precision, so restarting the same activity
    within the same wall-clock second (a quick Pause -> Resume, or an
    accidental double-click) collides with the (activity_id, start_time)
    dedup index the previous session for that activity already occupies.
    Rather than let that 500, nudge the new start a second forward and
    retry — imperceptible in practice, and far better than crashing the
    one thing Resume is supposed to reliably do.
    """
    stop_running_session()
    start = datetime.now()
    with get_db() as conn:
        for _ in range(5):
            try:
                cur = conn.execute(
                    "INSERT INTO sessions (activity_id, start_time, end_time) VALUES (?, ?, NULL)",
                    (activity_id, start.isoformat(timespec="seconds")),
                )
                return cur.lastrowid
            except sqlite3.IntegrityError:
                start += timedelta(seconds=1)
        raise RuntimeError("Could not start a new session (repeated timestamp collision)")


def get_sessions_in_range(range_start: date_cls, range_end_exclusive: date_cls):
    """All sessions overlapping [range_start, range_end_exclusive) at all,
    including a currently-running one (end_time NULL is treated as now).
    """
    rs = datetime.combine(range_start, datetime.min.time()).isoformat()
    re_ = datetime.combine(range_end_exclusive, datetime.min.time()).isoformat()
    with get_db() as conn:
        rows = conn.execute(
            """
            SELECT * FROM sessions
            WHERE start_time < ? AND (end_time IS NULL OR end_time > ?)
            ORDER BY start_time
            """,
            (re_, rs),
        ).fetchall()
        return [dict(r) for r in rows]


def get_all_sessions():
    """Every session, unfiltered. Kept for completeness/debugging — sync
    uses get_all_completed_sessions() instead, see there for why."""
    with get_db() as conn:
        rows = conn.execute("SELECT * FROM sessions ORDER BY start_time").fetchall()
        return [dict(r) for r in rows]


def get_all_completed_sessions():
    """Every *finished* session — what sync hands back to a syncing
    device. A still-running session (end_time NULL) is deliberately
    never included here.

    That's not just "not synced yet" — it's excluded on purpose, because
    a receiving device treats a null end_time in its own store as "I'm
    currently running this," and that ambiguity actively broke things
    when a running session used to leak through here: another device
    would show that activity as running (a session it never started),
    and if it then started its own timer, its own stop-whatever's-running
    logic would stop that *foreign* session instead of anything of its
    own. Only ever handing back completed sessions means "end_time NULL
    in my local store" always means "a timer I started," full stop.
    """
    with get_db() as conn:
        rows = conn.execute(
            "SELECT * FROM sessions WHERE end_time IS NOT NULL ORDER BY start_time"
        ).fetchall()
        return [dict(r) for r in rows]


def insert_session_raw(activity_id: str, start_time: str, end_time: str):
    """Insert a completed session as-is (no "stop whatever's running"
    side effect — that's only for the live start/stop flow). Used by
    sync to insert historical sessions pushed from another device.
    Returns True if inserted, False if a session with the same
    (activity_id, start_time) already exists (sync's de-dup rule). Checks
    explicitly rather than relying solely on the unique index, since that
    index falls back to non-unique on a pre-existing database with a
    duplicate pair already in it (see _ensure_session_dedup_index)."""
    with get_db() as conn:
        existing = conn.execute(
            "SELECT 1 FROM sessions WHERE activity_id = ? AND start_time = ?",
            (activity_id, start_time),
        ).fetchone()
        if existing:
            return False
        try:
            conn.execute(
                "INSERT INTO sessions (activity_id, start_time, end_time) VALUES (?, ?, ?)",
                (activity_id, start_time, end_time),
            )
            return True
        except sqlite3.IntegrityError:
            return False


def get_session(session_id: int):
    with get_db() as conn:
        row = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
        return dict(row) if row else None


def get_sessions_for_day(activity_id: str, day: date_cls):
    """Raw session rows for one activity on one calendar day (by
    start_time's own date — not clipped/split), for the History edit UI.
    Editing acts on the real row, so it needs the real, un-clipped one."""
    with get_db() as conn:
        rows = conn.execute(
            "SELECT * FROM sessions WHERE activity_id = ? AND date(start_time) = ? ORDER BY start_time",
            (activity_id, day.isoformat()),
        ).fetchall()
        return [dict(r) for r in rows]


def update_session(session_id: int, start_time: str, end_time: str):
    """Edit an existing session's times (manual correction/backdating).
    Raises ValueError for an invalid range, sqlite3.IntegrityError if it
    now collides with another session's (activity_id, start_time)."""
    if parse_dt(end_time) <= parse_dt(start_time):
        raise ValueError("end_time must be after start_time")
    with get_db() as conn:
        conn.execute(
            "UPDATE sessions SET start_time = ?, end_time = ? WHERE id = ?",
            (start_time, end_time, session_id),
        )


def delete_session(session_id: int):
    with get_db() as conn:
        conn.execute("DELETE FROM sessions WHERE id = ?", (session_id,))


def create_session_manual(activity_id: str, start_time: str, end_time: str):
    """A user manually backdating/adding a session they forgot to track —
    distinct from insert_session_raw (sync's silent-skip-on-duplicate);
    this one is a deliberate single write and should surface a real error
    if it collides with an existing session instead of quietly no-op'ing."""
    if parse_dt(end_time) <= parse_dt(start_time):
        raise ValueError("end_time must be after start_time")
    with get_db() as conn:
        cur = conn.execute(
            "INSERT INTO sessions (activity_id, start_time, end_time) VALUES (?, ?, ?)",
            (activity_id, start_time, end_time),
        )
        return cur.lastrowid


def get_today_timeline():
    """Today's sessions in chronological order, each clipped to today's
    boundaries (a session that crosses midnight only shows the part that
    falls on today) — the "what did I do, and when" view. A currently
    running session is included with its end clipped to now."""
    today = date_cls.today()
    now = datetime.now()
    sessions = get_sessions_in_range(today, today + timedelta(days=1))
    activities = {a["id"]: a for a in list_activities(include_archived=True)}

    entries = []
    for s in sessions:
        st = parse_dt(s["start_time"])
        en = parse_dt(s["end_time"]) if s["end_time"] else now
        for day, secs in split_session_by_day(st, en):
            if day != today or secs <= 0:
                continue
            chunk_start = max(st, datetime.combine(today, datetime.min.time()))
            chunk_end = min(en, datetime.combine(today, datetime.min.time()) + timedelta(days=1))
            a = activities.get(s["activity_id"])
            entries.append(
                {
                    "session_id": s["id"],
                    "activity_id": s["activity_id"],
                    "activity_name": a["name"] if a else "?",
                    "color": a["color"] if a else "#999999",
                    "category": a["category"] if a else DEFAULT_CATEGORY,
                    "start_time": chunk_start.isoformat(timespec="seconds"),
                    "end_time": chunk_end.isoformat(timespec="seconds"),
                    "seconds": secs,
                    "ongoing": s["end_time"] is None,
                }
            )
    entries.sort(key=lambda e: e["start_time"])
    return entries


def delete_activity(activity_id):
    """Permanently delete an activity and all of its sessions (cascade).
    There's no undo — the API layer is expected to have the client confirm."""
    with get_db() as conn:
        conn.execute("DELETE FROM sessions WHERE activity_id = ?", (activity_id,))
        conn.execute("DELETE FROM activities WHERE id = ?", (activity_id,))


# -------------------------------------------------------------- auth

def create_auth_token(days: int) -> str:
    token = secrets.token_urlsafe(32)
    expires = (datetime.now() + timedelta(days=days)).isoformat()
    with get_db() as conn:
        conn.execute(
            "INSERT INTO auth_sessions (token, expires_at) VALUES (?, ?)",
            (token, expires),
        )
    return token


def is_token_valid(token: str) -> bool:
    if not token:
        return False
    with get_db() as conn:
        row = conn.execute(
            "SELECT expires_at FROM auth_sessions WHERE token = ?", (token,)
        ).fetchone()
    if not row:
        return False
    return datetime.fromisoformat(row["expires_at"]) > datetime.now()


def delete_auth_token(token: str):
    with get_db() as conn:
        conn.execute("DELETE FROM auth_sessions WHERE token = ?", (token,))


def purge_expired_tokens():
    with get_db() as conn:
        conn.execute(
            "DELETE FROM auth_sessions WHERE expires_at <= ?", (datetime.now().isoformat(),)
        )
