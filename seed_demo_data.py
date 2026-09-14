"""
Populates tracker.db with realistic-looking demo data — activities across
all four categories, three weeks of varied session history, and one
timer left running — so History/Report/Today all look genuinely
populated for README screenshots or a GIF, rather than an empty app.

Won't touch a database that already has real activities in it unless you
pass --force, so it's safe to run without worrying about your own data:

    python seed_demo_data.py            # refuses if tracker.db has data
    python seed_demo_data.py --force    # wipes and reseeds anyway

Demo data is easy to tell apart from real use (recognizable activity
names, exactly this script's date range) and easy to remove — just
delete tracker.db and restart the app for a completely fresh one.
"""

import argparse
import random
import sys
from datetime import datetime, timedelta, date as date_cls

import db

# (name, color, category)
DEMO_ACTIVITIES = [
    ("Deep Work", "#8ab4f8", "study"),
    ("Reading", "#c58af9", "study"),
    ("Online Course", "#5bb974", "study"),
    ("Gaming", "#f28b82", "entertainment"),
    ("Movies & Shows", "#ff8a65", "entertainment"),
    ("Meditation", "#81c995", "rest"),
    ("Nap", "#a7c8f0", "rest"),
    ("Meals", "#fdd663", "basic_needs"),
    ("Exercise", "#4fd1c5", "basic_needs"),
]

# Roughly how many minutes a session in each activity tends to run.
DURATION_MINUTES = {
    "Deep Work": (45, 140),
    "Reading": (20, 60),
    "Online Course": (30, 90),
    "Gaming": (30, 120),
    "Movies & Shows": (25, 100),
    "Meditation": (10, 25),
    "Nap": (20, 50),
    "Meals": (15, 40),
    "Exercise": (20, 60),
}

DAYS_OF_HISTORY = 21


def build_day_sessions(activity_ids, day: date_cls, is_weekend: bool):
    """A plausible, non-overlapping schedule of sessions for one day."""
    sessions = []
    cursor = datetime.combine(day, datetime.min.time()) + timedelta(hours=7, minutes=random.randint(0, 40))

    if is_weekend:
        plan = ["Meals", "Reading", "Gaming", "Meals", "Movies & Shows", "Exercise", "Meals", "Meditation"]
    else:
        plan = ["Meals", "Deep Work", "Exercise", "Meals", "Online Course", "Deep Work", "Meals", "Gaming", "Meditation"]

    # Skip a couple of activities at random most days so the week doesn't
    # look mechanically identical.
    plan = [a for a in plan if random.random() > 0.15]

    for name in plan:
        lo, hi = DURATION_MINUTES[name]
        minutes = random.randint(lo, hi)
        gap = timedelta(minutes=random.randint(10, 70))
        cursor += gap
        start = cursor
        end = start + timedelta(minutes=minutes)
        sessions.append((activity_ids[name], start.isoformat(timespec="seconds"), end.isoformat(timespec="seconds")))
        cursor = end

    return sessions


def seed(force: bool):
    db.init_db()

    existing = db.list_activities(include_archived=True)
    if existing and not force:
        print(f"tracker.db already has {len(existing)} activit{'y' if len(existing)==1 else 'ies'} - refusing to seed on top of real data.")
        print("Re-run with --force to wipe it and reseed with demo data instead.")
        sys.exit(1)

    if existing and force:
        with db.get_db() as conn:
            conn.execute("DELETE FROM sessions")
            conn.execute("DELETE FROM activities")
        print(f"Cleared {len(existing)} existing activit{'y' if len(existing)==1 else 'ies'} (--force).")

    activity_ids = {}
    for name, color, category in DEMO_ACTIVITIES:
        activity_ids[name] = db.create_activity(name, color=color, category=category)

    today = date_cls.today()
    total_sessions = 0
    for offset in range(DAYS_OF_HISTORY, 0, -1):
        day = today - timedelta(days=offset)
        is_weekend = day.weekday() >= 5
        for activity_id, start, end in build_day_sessions(activity_ids, day, is_weekend):
            if db.insert_session_raw(activity_id, start, end):
                total_sessions += 1

    # Leave one timer running right now — the hero view is the first
    # thing anyone sees, and it looks far better mid-session than idle.
    db.start_session(activity_ids["Deep Work"])

    print(f"Seeded {len(DEMO_ACTIVITIES)} activities and {total_sessions} sessions across the last {DAYS_OF_HISTORY} days.")
    print('"Deep Work" is running right now for the Today view screenshot.')
    print("Delete tracker.db and restart the app any time to start completely fresh.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--force", action="store_true", help="wipe any existing activities/sessions and reseed")
    args = parser.parse_args()
    seed(force=args.force)
