# Activity Tracker

A local, offline-first activity/time tracker. Single SQLite file on your
laptop, no accounts, no cloud. The laptop is also installable as a PWA on
your phone, where it runs entirely offline against its own local copy of
your data — see **Phone / offline use** below for how that fits together.

## Setup (first time only)

```bash
python -m venv venv
venv\Scripts\activate
pip install -r requirements.txt
```

Then open [config.py](config.py) and change `PASSWORD` from `"changeme"`
to something only you know — this is what gates access from other
devices on the wifi network.

## Running

Double-click **start.bat**, or from a terminal:

```bash
python start.py
```

This prints two URLs:

- `https://127.0.0.1:8420/` — open this on the laptop itself
- `https://<your-lan-ip>:8420/` — open this on your phone's browser,
  while the phone is on the same wifi as the laptop

It also opens the localhost URL in your default browser automatically.

Log in with the password from `config.py`. The login is remembered on
that device/browser for 30 days (a cookie), so you won't need to
re-enter it every time.

### Demo data (for screenshots/GIFs)

To see the app populated with three weeks of realistic-looking activity
across all four categories — for a README screenshot, a demo GIF, or
just to see what it looks like in use — run:

```bash
python seed_demo_data.py
```

It refuses to touch a database that already has real activities in it
(pass `--force` if you genuinely want to wipe and reseed). Delete
`tracker.db` and restart the app any time to go back to empty.

### The certificate warning

The server speaks HTTPS with a **self-signed certificate** — there's no
paid/public certificate authority involved, since this only exists on
your own wifi. That means every browser will show a "connection is not
private" / "not secure" warning the first time it visits, on every
device. Click through it (e.g. Chrome: Advanced → Proceed). This is a
one-time thing per device — the cert is valid for 10 years — and it's
required: phones need HTTPS to let the app work with a PWA install and
to actually be usable with zero connectivity later (see below).

If your router ever reassigns the laptop's LAN IP, the cert regenerates
automatically on next launch (and needs re-accepting on each device once
more). Setting a DHCP reservation / static IP for the laptop in your
router avoids that entirely.

## Phone / offline use

The phone experience is a separate, self-contained copy of your data —
not a live window into the laptop's database.

1. On your phone, on the same wifi as the laptop (or over Tailscale —
   see below), open the HTTPS URL printed above, accept the certificate
   warning, and log in.
2. Use your browser's **Install app** / **Add to Home screen** option
   (Chrome on Android: menu → "Install app"). This installs a real app
   icon, not just a bookmark.
3. From then on, opening that icon works with **zero connectivity** —
   no wifi, no mobile data, nothing. Everything (today's view, starting
   and stopping timers, history, reports, adding activities) runs
   against a local copy of your data stored in the phone browser's
   IndexedDB. Nothing you do on the phone touches the laptop until you
   explicitly sync.
4. When you're back near the laptop on the same wifi — or anywhere at
   all if you're using Tailscale (below) — open the app and tap **Sync
   now** (top of the screen). It pushes anything new from the phone to
   the laptop, and pulls back anything new from the laptop — both ends
   end up with the full merged history. The status line shows when you
   last synced.

### Syncing (and installing) from anywhere with Tailscale

Plain wifi-only sync means both devices have to be on the same network
at sync time. If you install [Tailscale](https://tailscale.com) on both
the laptop and the phone, that requirement goes away entirely — Tailscale
gives the laptop a stable private IP (`100.x.y.z`) that the phone can
reach from anywhere with an internet connection, mobile data included.

- `start.py` auto-detects Tailscale (via the `tailscale` CLI) and prints
  a third URL alongside the localhost/LAN ones. The certificate's SAN
  list includes that IP automatically too, so it gets the same one-time
  "not private" warning as the others rather than a worse cert-mismatch
  error.
- If auto-detection doesn't find it (the CLI isn't on PATH), run
  `tailscale ip -4` yourself and set `TAILSCALE_IP` in `config.py` to
  the result.
- Use the Tailscale URL for the initial install/login step instead of
  the LAN one, and tap the ⚙ next to **Sync now** to set the phone's
  sync address to that same Tailscale URL. From then on, Sync works
  from anywhere, and it's stable even if the laptop's LAN IP later
  changes (which would otherwise mean re-entering a new address).
- This only changes how you *reach* the laptop for login/sync — it
  doesn't change the offline-first design at all. The phone still shows
  its own local copy always, per the "always local, Sync is the only
  merge point" behavior above; Tailscale just means the Sync button
  itself now has somewhere to reach, from anywhere.

A few things that follow from "manual sync, no conflict resolution"
(deliberately, to keep this simple — see the sync section of the code
for the full reasoning):

- **New** activities and completed sessions always sync over cleanly.
- If you *edit* an activity (rename/recolor) on one device after it's
  already been synced to the other, that edit does **not** propagate —
  whichever version already exists on a device stays as-is there. Make
  such edits after syncing, on whichever device you consider current.
- A still-running (not yet stopped) session is never synced — only
  completed ones. Stop the timer before you expect it to show up
  elsewhere.
- Sync is entirely manual. Nothing happens in the background, and the
  phone never silently shows "live" laptop data — what you see on the
  phone is always its own local copy until you tap Sync.
- Offline-cached content isn't behind the password once it's cached on
  the phone (there's no server to check a password against while
  offline) — the phone's copy is only as private as the phone itself.
  The laptop's own data, and anything reached over the network, stays
  behind the password exactly as before.

The laptop's own browser (opened via `127.0.0.1` or `localhost`) is
unaffected by any of this — it always talks live to the real SQLite
database, exactly as it always has.

## Notes

- All data lives in `tracker.db` (created next to this file on first
  run). Back it up like any other file if you care about the history.
- "Today" and history/report totals are always computed live from the
  `sessions` table by date range — nothing is pre-aggregated, so there's
  no midnight-rollover logic to worry about, and a session that crosses
  midnight is automatically split between the two days for reporting.
- Only one timer can run at a time; starting a new one stops whatever
  else was running.
- Keyboard shortcuts (Today tab): `1`–`9` start the corresponding
  activity, `0` or `Esc` stops the running one.
- Every activity is tagged with one of four fixed categories — Study,
  Entertainment, Rest, Basic Needs — set when you create it (or change
  later from the Activities tab). The Report view breaks time down by
  category as well as by individual activity. The set is intentionally
  fixed, not user-extensible, to keep that breakdown simple.
- While a timer is running, switching away from this browser tab
  (another app, another tab, phone locked) is tracked and shown as a
  small badge on the running activity — a focus nudge, not a permanent
  record. It resets whenever a new timer starts and doesn't survive a
  page reload; it isn't stored or synced anywhere.
- A running timer gets a subtle amber highlight after 4 continuous
  hours, as a nudge — not a popup.
- The three-way switch in the top bar picks between **Light**, **Dark**
  (graphite), and **OLED** (true black) — all sharing the same Google
  4-color accent identity, just adapted per background. Defaults to your
  system's light/dark preference the first time; the choice is then
  remembered per browser/device.
- Deleting an activity (Activities tab) permanently removes it and all
  of its tracked time after a confirmation prompt. Use Archive instead
  if you just want it out of the way without losing its history.
- Activities are identified by a UUID, not a plain number — needed so
  the phone and laptop can create activities independently (e.g. while
  offline) without their IDs ever colliding. If you're upgrading from an
  older copy of this app that used plain integer IDs, they're migrated
  to UUIDs automatically the first time you run the new version.
