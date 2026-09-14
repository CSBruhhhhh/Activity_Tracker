"""
Activity Tracker — FastAPI backend.

Everything runs locally against a single SQLite file (tracker.db). The
server binds to 0.0.0.0 so it's reachable from other devices (e.g. your
phone) on the same wifi network — see start.py for the launcher that
prints both URLs.

A single shared password (config.PASSWORD) gates every page and API
route except the login page itself. On success a random token is stored
in the auth_sessions table and handed to the browser as an HttpOnly
cookie, valid for config.SESSION_DAYS days.
"""

import re
import sqlite3
from datetime import datetime, date as date_cls, timedelta
from collections import defaultdict

from fastapi import FastAPI, Request, Depends, HTTPException, Form, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, RedirectResponse, JSONResponse, FileResponse
from fastapi.staticfiles import StaticFiles

import db
import config

app = FastAPI(title="Activity Tracker")

HEX_COLOR_RE = re.compile(r"^#[0-9A-Fa-f]{6}$")

# The phone's installed PWA is pinned to whatever origin it was installed
# from (e.g. the LAN IP), but the Sync target can be a *different* address
# for the same server (e.g. a Tailscale IP) — that's a genuine
# cross-origin request from the browser's point of view. Without this,
# the browser's CORS preflight silently rejects it before the request
# ever reaches this app, and the failure is indistinguishable from the
# laptop actually being unreachable (both surface as a generic fetch
# TypeError client-side) — confirmed by reproducing it directly in a
# browser before writing this fix. Scoped to private/Tailscale address
# ranges only, never the public internet.
_PRIVATE_ORIGIN_REGEX = (
    r"^https?://("
    r"localhost"
    r"|127\.0\.0\.1"
    r"|192\.168\.\d{1,3}\.\d{1,3}"
    r"|10\.\d{1,3}\.\d{1,3}\.\d{1,3}"
    r"|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}"
    r"|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}"  # Tailscale CGNAT range
    r"|[a-zA-Z0-9-]+\.tail[a-zA-Z0-9]+\.ts\.net"  # Tailscale MagicDNS hostname (real trusted cert)
    r")(:\d+)?$"
)
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=_PRIVATE_ORIGIN_REGEX,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

db.init_db()


# --------------------------------------------------------------- auth

def _client_token(request: Request) -> str:
    return request.cookies.get("session", "")


def is_authed(request: Request) -> bool:
    return db.is_token_valid(_client_token(request))


def require_api_auth(request: Request):
    if not is_authed(request):
        raise HTTPException(status_code=401, detail="Not authenticated")


@app.exception_handler(HTTPException)
async def json_error_handler(request: Request, exc: HTTPException):
    return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})


@app.get("/login", response_class=HTMLResponse)
def login_page(request: Request):
    if is_authed(request):
        return RedirectResponse(url="/")
    return FileResponse("static/login.html")


@app.post("/login")
def login_submit(password: str = Form(...)):
    if password != config.PASSWORD:
        return RedirectResponse(url="/login?error=1", status_code=303)
    db.purge_expired_tokens()
    token = db.create_auth_token(config.SESSION_DAYS)
    resp = RedirectResponse(url="/", status_code=303)
    resp.set_cookie(
        "session",
        token,
        max_age=config.SESSION_DAYS * 24 * 3600,
        httponly=True,
        samesite="lax",
    )
    return resp


@app.get("/logout")
def logout(request: Request):
    token = _client_token(request)
    if token:
        db.delete_auth_token(token)
    resp = RedirectResponse(url="/login")
    resp.delete_cookie("session")
    return resp


# --------------------------------------------------------------- pages

@app.get("/", response_class=HTMLResponse)
def index():
    """Always serves the shell, logged in or not.

    This used to redirect to /login server-side when unauthenticated —
    but that meant the service worker's offline-cached copy of "/" was
    whatever the auth state happened to be at the moment it was first
    fetched (the shell, or a redirect to the login page), and if it had
    cached the login page, the phone would be stuck at a login form it
    can't submit with the laptop unreachable, unable to ever reach the
    actual offline-capable app underneath. "/" is static markup with no
    real data in it either way (data comes from /api/* live, or from the
    phone's own IndexedDB in local mode) — the client decides what to do
    with it: app.js redirects to /login itself if a live-mode API call
    comes back 401, and local mode never depends on the cookie at all.
    """
    return FileResponse("static/index.html")


@app.get("/service-worker.js")
def service_worker():
    """Served at the root, not /static/service-worker.js, on purpose.

    A service worker's default control scope is the *directory containing
    its script URL* — registering it from /static/service-worker.js means
    it can only ever intercept requests under /static/*, never "/" itself.
    That's exactly the bug that made the app fail to open on the phone
    once the laptop (and Tailscale) went fully offline: the page shell at
    "/" was never covered by the worker, so with no server reachable the
    navigation just failed outright — the offline-cached shell existed but
    nothing was allowed to serve it for that URL. Serving the script from
    root gives it the default scope "/" so it can actually cover the page
    that boots the whole offline-capable app.
    """
    response = FileResponse("static/service-worker.js", media_type="application/javascript")
    response.headers["Cache-Control"] = "no-cache"
    return response


@app.middleware("http")
async def no_cache_static(request: Request, call_next):
    """Without this, browsers apply heuristic caching to /static/* (no
    explicit Cache-Control was set) and can keep serving an old JS/CSS
    file for a while even after it's changed on disk and the page is
    reloaded — confirmed directly while testing this app: a stale
    localdb.js kept getting served after an edit despite hard reloads.
    `no-cache` still lets the browser use its copy after a cheap
    If-None-Match round trip (a 304 when the ETag matches, unchanged
    file), it just stops it from skipping that check entirely.

    "/" and "/login" need the exact same treatment, and missing it here
    was a real bug: those pages are what actually contain the service
    worker *registration* script. A client stuck on the old broken-scope
    worker (see /service-worker.js) is supposed to self-heal the next
    time it loads the page online — but without this header, a heuristically
    cached copy of "/" could keep getting served instead of the real
    current file, silently perpetuating the exact bug it was supposed to
    fix no matter how many times it's reloaded "online"."""
    response = await call_next(request)
    if request.url.path.startswith("/static/") or request.url.path in ("/", "/login"):
        response.headers["Cache-Control"] = "no-cache"
    return response


app.mount("/static", StaticFiles(directory="static"), name="static")


# ---------------------------------------------------------- activities

@app.get("/api/categories")
def api_categories(_: None = Depends(require_api_auth)):
    return {"categories": [{"id": c, **db.CATEGORY_META[c]} for c in db.CATEGORIES]}


@app.get("/api/activities")
def api_list_activities(include_archived: bool = False, _: None = Depends(require_api_auth)):
    return db.list_activities(include_archived=include_archived)


def _clean_color(color):
    if color and HEX_COLOR_RE.match(color):
        return color
    return None


@app.post("/api/activities")
def api_create_activity(payload: dict, _: None = Depends(require_api_auth)):
    name = (payload.get("name") or "").strip()
    if not name:
        raise HTTPException(400, "Name is required")
    color = _clean_color(payload.get("color"))
    category = db.clean_category(payload.get("category"))
    activity_id = db.create_activity(name, color, category=category)
    return db.get_activity(activity_id)


@app.put("/api/activities/{activity_id}")
def api_update_activity(activity_id: str, payload: dict, _: None = Depends(require_api_auth)):
    if not db.get_activity(activity_id):
        raise HTTPException(404, "Activity not found")
    name = payload.get("name")
    color = _clean_color(payload.get("color")) if "color" in payload else None
    archived = payload.get("archived")
    category = payload.get("category")
    db.update_activity(activity_id, name=name, color=color, archived=archived, category=category)
    return db.get_activity(activity_id)


@app.delete("/api/activities/{activity_id}")
def api_delete_activity(activity_id: str, _: None = Depends(require_api_auth)):
    if not db.get_activity(activity_id):
        raise HTTPException(404, "Activity not found")
    db.delete_activity(activity_id)
    return {"deleted": True}


# ----------------------------------------------------------------- sync

@app.post("/api/sync")
def api_sync(payload: dict, request: Request):
    """Manual phone <-> laptop sync. The caller (phone) sends whatever
    activities/sessions it has that this server might not; anything with
    an id/key already present here is left alone (insert-missing-only —
    we don't merge edits). The full current dataset is handed back so the
    caller can pull in anything it was missing too, in one round trip.

    Auth here deliberately isn't cookie-only: the phone's installed PWA
    is pinned to whatever origin it was installed from, but the sync
    target can be a *different* address for the same server (e.g. LAN vs
    Tailscale) — a session cookie set for one origin is never sent to the
    other, browsers don't share cookies across origins even for the same
    physical server. So sync also accepts the shared password directly
    in the request body as an alternative to the cookie.
    """
    if not is_authed(request) and payload.get("password") != config.PASSWORD:
        raise HTTPException(401, "Not authenticated")
    incoming_activities = payload.get("activities") or []
    incoming_sessions = payload.get("sessions") or []

    inserted_activities = 0
    for a in incoming_activities:
        activity_id = a.get("id")
        name = (a.get("name") or "").strip()
        if not activity_id or not name:
            continue
        if db.get_activity(activity_id):
            continue  # already exists here — existing version wins, no overwrite
        color = _clean_color(a.get("color")) or db.next_auto_color()
        category = db.clean_category(a.get("category"))
        db.create_activity(name, color, activity_id=activity_id, created_at=a.get("created_at"), category=category)
        if a.get("archived"):
            db.update_activity(activity_id, archived=True)
        inserted_activities += 1

    inserted_sessions = 0
    for s in incoming_sessions:
        activity_id = s.get("activity_id")
        start_time = s.get("start_time")
        end_time = s.get("end_time")
        # Only completed sessions are synced — a still-running session is
        # inherently local/live state, not history to merge yet.
        if not activity_id or not start_time or not end_time:
            continue
        if not db.get_activity(activity_id):
            continue  # its activity didn't come through above; skip rather than error
        if db.insert_session_raw(activity_id, start_time, end_time):
            inserted_sessions += 1

    return {
        "inserted_activities": inserted_activities,
        "inserted_sessions": inserted_sessions,
        "activities": db.list_activities(include_archived=True),
        "sessions": db.get_all_completed_sessions(),
    }


# --------------------------------------------------------------- timer

@app.get("/api/status")
def api_status(_: None = Depends(require_api_auth)):
    running = db.get_running_session()
    if not running:
        return {"running": None}
    activity = db.get_activity(running["activity_id"])
    return {
        "running": {
            "session_id": running["id"],
            "activity_id": running["activity_id"],
            "activity_name": activity["name"] if activity else "?",
            "start_time": running["start_time"],
        }
    }


@app.post("/api/timer/start/{activity_id}")
def api_start(activity_id: str, _: None = Depends(require_api_auth)):
    if not db.get_activity(activity_id):
        raise HTTPException(404, "Activity not found")
    db.start_session(activity_id)
    return api_status()


@app.post("/api/timer/stop")
def api_stop(_: None = Depends(require_api_auth)):
    db.stop_running_session()
    return {"running": None}


# ----------------------------------------------------- manual session edits

@app.get("/api/sessions")
def api_list_sessions(
    activity_id: str = Query(...),
    date: str = Query(...),
    _: None = Depends(require_api_auth),
):
    """Individual (un-clipped) sessions for one activity on one day —
    backs the History view's edit panel."""
    if not db.get_activity(activity_id):
        raise HTTPException(404, "Activity not found")
    try:
        day = date_cls.fromisoformat(date)
    except ValueError:
        raise HTTPException(400, "Invalid date")
    return db.get_sessions_for_day(activity_id, day)


@app.post("/api/sessions")
def api_create_session(payload: dict, _: None = Depends(require_api_auth)):
    """Manually add a session for time you forgot to track live."""
    activity_id = payload.get("activity_id")
    start_time = payload.get("start_time")
    end_time = payload.get("end_time")
    if not activity_id or not start_time or not end_time:
        raise HTTPException(400, "activity_id, start_time, and end_time are required")
    if not db.get_activity(activity_id):
        raise HTTPException(404, "Activity not found")
    try:
        session_id = db.create_session_manual(activity_id, start_time, end_time)
    except ValueError as e:
        raise HTTPException(400, str(e))
    except sqlite3.IntegrityError:
        raise HTTPException(409, "A session for this activity already starts at that exact time")
    return db.get_session(session_id)


@app.put("/api/sessions/{session_id}")
def api_update_session(session_id: int, payload: dict, _: None = Depends(require_api_auth)):
    existing = db.get_session(session_id)
    if not existing:
        raise HTTPException(404, "Session not found")
    start_time = payload.get("start_time", existing["start_time"])
    end_time = payload.get("end_time", existing["end_time"])
    if not end_time:
        raise HTTPException(400, "Can't manually edit a still-running session — stop or pause it first")
    try:
        db.update_session(session_id, start_time, end_time)
    except ValueError as e:
        raise HTTPException(400, str(e))
    except sqlite3.IntegrityError:
        raise HTTPException(409, "A session for this activity already starts at that exact time")
    return db.get_session(session_id)


@app.delete("/api/sessions/{session_id}")
def api_delete_session(session_id: int, _: None = Depends(require_api_auth)):
    if not db.get_session(session_id):
        raise HTTPException(404, "Session not found")
    db.delete_session(session_id)
    return {"deleted": True}


# ------------------------------------------------------------ aggregation

def _aggregate_range(start_date: date_cls, end_date: date_cls):
    """Per-day, per-activity seconds for [start_date, end_date] inclusive.
    A running session is counted up to now. Returns:
      totals: {date_iso: {activity_id: seconds}}
      sessions: raw overlapping session rows (for longest-session calc)
    """
    sessions = db.get_sessions_in_range(start_date, end_date + timedelta(days=1))
    now = datetime.now()
    totals = defaultdict(lambda: defaultdict(float))
    for s in sessions:
        st = db.parse_dt(s["start_time"])
        en = db.parse_dt(s["end_time"]) if s["end_time"] else now
        for day, secs in db.split_session_by_day(st, en):
            if start_date <= day <= end_date:
                totals[day.isoformat()][s["activity_id"]] += secs
    return totals, sessions


def _parse_date(s: str, fallback: date_cls) -> date_cls:
    try:
        return date_cls.fromisoformat(s)
    except (TypeError, ValueError):
        return fallback


@app.get("/api/today")
def api_today(_: None = Depends(require_api_auth)):
    today = date_cls.today()
    totals, _sessions = _aggregate_range(today, today)
    day_totals = totals.get(today.isoformat(), {})
    activities = db.list_activities(include_archived=False)
    running = db.get_running_session()
    result = []
    for a in activities:
        seconds = day_totals.get(a["id"], 0.0)
        result.append(
            {
                "id": a["id"],
                "name": a["name"],
                "color": a["color"],
                "category": a["category"],
                "today_seconds": seconds,
                "running": bool(running and running["activity_id"] == a["id"]),
            }
        )
    running_info = None
    if running:
        running_info = {"activity_id": running["activity_id"], "start_time": running["start_time"]}
    return {
        "date": today.isoformat(),
        "activities": result,
        "running": running_info,
        "timeline": db.get_today_timeline(),
    }


@app.get("/api/history")
def api_history(
    start: str = Query(None),
    end: str = Query(None),
    _: None = Depends(require_api_auth),
):
    today = date_cls.today()
    end_date = _parse_date(end, today)
    start_date = _parse_date(start, today - timedelta(days=6))
    if start_date > end_date:
        start_date, end_date = end_date, start_date

    totals, _sessions = _aggregate_range(start_date, end_date)
    activities = {a["id"]: a for a in db.list_activities(include_archived=True)}

    days = []
    cur = start_date
    while cur <= end_date:
        day_totals = totals.get(cur.isoformat(), {})
        days.append(
            {
                "date": cur.isoformat(),
                "totals": {str(aid): secs for aid, secs in day_totals.items()},
            }
        )
        cur += timedelta(days=1)

    used_ids = {aid for day in totals.values() for aid in day.keys()}
    legend = [
        {"id": a["id"], "name": a["name"], "color": a["color"], "created_at": a["created_at"]}
        for a in activities.values()
        if a["id"] in used_ids
    ]
    legend.sort(key=lambda a: a["created_at"])
    for a in legend:
        del a["created_at"]

    return {"start": start_date.isoformat(), "end": end_date.isoformat(), "days": days, "activities": legend}


@app.get("/api/report")
def api_report(
    start: str = Query(None),
    end: str = Query(None),
    _: None = Depends(require_api_auth),
):
    today = date_cls.today()
    end_date = _parse_date(end, today)
    start_date = _parse_date(start, today - timedelta(days=6))
    if start_date > end_date:
        start_date, end_date = end_date, start_date

    totals, sessions = _aggregate_range(start_date, end_date)
    activities = {a["id"]: a for a in db.list_activities(include_archived=True)}

    per_activity = defaultdict(float)
    for day in totals.values():
        for aid, secs in day.items():
            per_activity[aid] += secs

    total_seconds = sum(per_activity.values())

    breakdown = []
    for aid, secs in sorted(per_activity.items(), key=lambda kv: -kv[1]):
        a = activities.get(aid)
        breakdown.append(
            {
                "id": aid,
                "name": a["name"] if a else "?",
                "color": a["color"] if a else "#999999",
                "seconds": secs,
                "pct": (secs / total_seconds * 100) if total_seconds > 0 else 0,
            }
        )

    top_activity = breakdown[0] if breakdown else None

    per_category = defaultdict(float)
    for aid, secs in per_activity.items():
        a = activities.get(aid)
        cat = (a["category"] if a and a.get("category") in db.CATEGORIES else db.DEFAULT_CATEGORY)
        per_category[cat] += secs
    category_breakdown = [
        {
            "id": cat,
            "label": db.CATEGORY_META[cat]["label"],
            "icon": db.CATEGORY_META[cat]["icon"],
            "color": db.CATEGORY_META[cat]["color"],
            "seconds": secs,
            "pct": (secs / total_seconds * 100) if total_seconds > 0 else 0,
        }
        for cat, secs in sorted(per_category.items(), key=lambda kv: -kv[1])
    ]

    longest = None
    now = datetime.now()
    for s in sessions:
        st = db.parse_dt(s["start_time"])
        en = db.parse_dt(s["end_time"]) if s["end_time"] else now
        dur = (en - st).total_seconds()
        if longest is None or dur > longest["seconds"]:
            a = activities.get(s["activity_id"])
            longest = {
                "activity_name": a["name"] if a else "?",
                "color": a["color"] if a else "#999999",
                "seconds": dur,
                "start_time": s["start_time"],
                "end_time": s["end_time"],
                "ongoing": s["end_time"] is None,
            }

    return {
        "start": start_date.isoformat(),
        "end": end_date.isoformat(),
        "total_seconds": total_seconds,
        "top_activity": top_activity,
        "breakdown": breakdown,
        "category_breakdown": category_breakdown,
        "longest_session": longest,
    }
