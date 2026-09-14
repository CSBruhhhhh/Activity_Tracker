// Activity Tracker frontend — vanilla JS, no build step, no external libs.

const IDLE_THRESHOLD_SECONDS = 4 * 3600;

// Fixed set of task categories — mirrors db.py's CATEGORIES/CATEGORY_META
// and localdb.js's copy of the same. Hardcoded rather than fetched so the
// picker UI renders instantly with zero network dependency either mode.
const CATEGORIES = ["study", "entertainment", "rest", "basic_needs"];
const DEFAULT_CATEGORY = "study";
const CATEGORY_META = {
  study: { label: "Study", icon: "📚", color: "#8ab4f8" },
  entertainment: { label: "Entertainment", icon: "🎮", color: "#f28b82" },
  rest: { label: "Rest", icon: "🌙", color: "#81c995" },
  basic_needs: { label: "Basic Needs", icon: "🍽️", color: "#fdd663" },
};

// ------------------------------------------------------------- utilities

function fmtDuration(totalSeconds) {
  totalSeconds = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  const pad = (n) => String(n).padStart(2, "0");
  if (h > 0) return `${h}:${pad(m)}:${pad(s)}`;
  return `${m}:${pad(s)}`;
}

function fmtClock(isoString) {
  const d = new Date(isoString);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function fmtDayLabel(dateIso) {
  const d = new Date(dateIso + "T00:00:00");
  return d.toLocaleDateString([], { weekday: "short", month: "numeric", day: "numeric" });
}

function fmtDayLabelParts(dateIso) {
  const d = new Date(dateIso + "T00:00:00");
  return {
    day: d.toLocaleDateString([], { weekday: "short" }),
    date: d.toLocaleDateString([], { month: "numeric", day: "numeric" }),
  };
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...opts,
  });
  if (res.status === 401) {
    window.location.href = "/login";
    throw new Error("unauthenticated");
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.detail || `Request failed: ${res.status}`);
  }
  return res.json();
}

function isoDate(d) {
  return d.toISOString().slice(0, 10);
}

// ----------------------------------------------------------- data layer
//
// Two devices, two backends, one set of rendering code. The laptop's own
// browser talks straight to the live REST API; the phone reads and writes
// its own IndexedDB copy exclusively, reconciling with the laptop only
// via "Sync now".
//
// Which one a given browser IS used to be guessed from the hostname
// (127.0.0.1/localhost = laptop, anything else = phone) — but that guess
// breaks the moment the *laptop's own* browser is opened via its LAN or
// Tailscale address instead of literally typing "localhost" (exactly
// what Tailscale-based sync setup requires). A misdetected laptop then
// silently runs in local mode: timers stopped there land in that
// browser's own IndexedDB instead of the real database, sync from the
// phone finds "nothing new" because the laptop's data never reached the
// server, and the laptop's own view never reflects what the phone pushed
// because it's reading its own separate local copy, not the live one.
//
// So the hostname is only a first-run *guess*; the actual answer is a
// per-browser localStorage override (persists across reloads, never
// synced — it's a fact about this specific browser, not app data) that
// the device-mode toggle below lets you correct once and forget.
const DEVICE_MODE_KEY = "deviceMode"; // "live" | "local", absent = guess from hostname

function guessLocalMode() {
  return location.hostname !== "127.0.0.1" && location.hostname !== "localhost";
}

function computeLocalMode() {
  let override = null;
  try {
    override = localStorage.getItem(DEVICE_MODE_KEY);
  } catch (e) {
    /* localStorage unavailable — fall back to the hostname guess */
  }
  if (override === "live") return false;
  if (override === "local") return true;
  return guessLocalMode();
}

const LOCAL_MODE = computeLocalMode();

const Data = LOCAL_MODE
  ? {
      listActivities: (includeArchived) => LocalDB.listActivities(includeArchived),
      createActivity: (payload) => LocalDB.createActivity(payload),
      updateActivity: (id, payload) => LocalDB.updateActivity(id, payload),
      deleteActivity: (id) => LocalDB.deleteActivity(id),
      startTimer: (id) => LocalDB.startTimer(id),
      stopTimer: () => LocalDB.stopTimer(),
      getToday: () => LocalDB.getToday(),
      getHistory: (start, end) => LocalDB.getHistory(start, end),
      getReport: (start, end) => LocalDB.getReport(start, end),
      getSessionsForDay: (activityId, date) => LocalDB.getSessionsForDay(activityId, date),
      createSession: (payload) => LocalDB.createSessionManual(payload),
      updateSession: (id, payload) => LocalDB.updateSession(id, payload),
      deleteSession: (id) => LocalDB.deleteSession(id),
    }
  : {
      listActivities: (includeArchived) => api(`/api/activities?include_archived=${!!includeArchived}`),
      createActivity: (payload) => api("/api/activities", { method: "POST", body: JSON.stringify(payload) }),
      updateActivity: (id, payload) => api(`/api/activities/${id}`, { method: "PUT", body: JSON.stringify(payload) }),
      deleteActivity: (id) => api(`/api/activities/${id}`, { method: "DELETE" }),
      startTimer: (id) => api(`/api/timer/start/${id}`, { method: "POST" }),
      stopTimer: () => api("/api/timer/stop", { method: "POST" }),
      getToday: () => api("/api/today"),
      getHistory: (start, end) => api(`/api/history?start=${start}&end=${end}`),
      getReport: (start, end) => api(`/api/report?start=${start}&end=${end}`),
      getSessionsForDay: (activityId, date) => api(`/api/sessions?activity_id=${activityId}&date=${date}`),
      createSession: (payload) => api("/api/sessions", { method: "POST", body: JSON.stringify(payload) }),
      updateSession: (id, payload) => api(`/api/sessions/${id}`, { method: "PUT", body: JSON.stringify(payload) }),
      deleteSession: (id) => api(`/api/sessions/${id}`, { method: "DELETE" }),
    };

// ---------------------------------------------------------------- tabs

const views = ["today", "history", "report", "activities"];
function switchView(name) {
  for (const v of views) {
    document.getElementById(`view-${v}`).classList.toggle("active", v === name);
    document.querySelector(`.tab[data-view="${v}"]`).classList.toggle("active", v === name);
  }
  if (name === "today") startTodayPolling();
  else stopTodayPolling();
  if (name === "history") loadHistory();
  if (name === "report") {
    loadReport();
    loadTodayTimelineWidget();
  }
  if (name === "activities") loadActivityManageList();
}

document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => switchView(btn.dataset.view));
});

// ------------------------------------------------------ tab-switch tracking
//
// Page Visibility API: flags when you've switched away from this browser
// tab (another app, another tab, phone locked, ...) while a timer is
// running — a lightweight focus nudge, not a strict audit log. Purely
// live/in-memory: it resets whenever the running activity changes and
// doesn't survive a reload, on purpose (it's a "just now" signal, not
// history to store or sync).
let tabSwitchCount = 0;
let tabHiddenSinceMs = null;
let tabHiddenTotalMs = 0;
let tabTrackedRunningKey = null; // `${activity_id}|${start_time}` of the run we're counting for

function resetTabSwitchTracking() {
  tabSwitchCount = 0;
  tabHiddenSinceMs = null;
  tabHiddenTotalMs = 0;
}

function tabSwitchBadgeHtml() {
  if (tabSwitchCount === 0) return "";
  const awayText = tabHiddenTotalMs >= 1000 ? `, ${fmtDuration(tabHiddenTotalMs / 1000)} away` : "";
  return `<span class="tab-switch-flag" title="Times you've switched away from this tab while this timer was running">🔀 ${tabSwitchCount} switch${tabSwitchCount === 1 ? "" : "es"}${awayText}</span>`;
}

// Patches the badge in place when you return to the tab — no need to wait
// for the next poll, and no full re-render (which would replay entrance
// animations for no reason).
function refreshTabSwitchBadgeInPlace() {
  const meta = document.querySelector(".hero-meta");
  if (!meta) return;
  let badge = meta.querySelector(".tab-switch-flag");
  const html = tabSwitchBadgeHtml();
  if (!html) {
    if (badge) badge.remove();
    return;
  }
  if (badge) {
    badge.outerHTML = html;
  } else {
    meta.insertAdjacentHTML("beforeend", html);
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    tabHiddenSinceMs = Date.now();
    // Only worth counting if a timer is actually running right now.
    if (currentTodayData && currentTodayData.running) tabSwitchCount++;
  } else {
    if (tabHiddenSinceMs != null) {
      tabHiddenTotalMs += Date.now() - tabHiddenSinceMs;
      tabHiddenSinceMs = null;
    }
    refreshTabSwitchBadgeInPlace();
  }
});

// -------------------------------------------------------------- today

let todayPollHandle = null;
let todayTickHandle = null;
let lastActivityOrder = []; // for number-key shortcuts
let currentTodayData = null;
// Detects real structural changes so the periodic background poll doesn't
// replay entrance animations on every sync when nothing actually changed.
let lastRenderSignature = null;

// -------------------------------------------------------------- history
// Set by renderHistoryTable, read by openDayEditModal (a cell click) to
// look up the clicked activity's name/color without a second fetch.
let lastHistoryData = null;

function todaySignature(data) {
  const runningId = data.running ? data.running.activity_id : null;
  return `${runningId}|${data.activities.map((a) => a.id).join(",")}`;
}

// A full re-render (loadToday) rebuilds the DOM and is what drives the
// entrance animations, so it only needs to run every few seconds to stay
// in sync (e.g. with actions taken from another device). The running
// timer itself is updated every second by a separate, lightweight tick
// that just patches text content — no DOM rebuild, so cards don't
// re-animate on every tick.
function startTodayPolling() {
  loadToday();
  if (!todayPollHandle) todayPollHandle = setInterval(loadToday, 4000);
  if (!todayTickHandle) todayTickHandle = setInterval(tickHeroTimer, 1000);
}
function stopTodayPolling() {
  if (todayPollHandle) {
    clearInterval(todayPollHandle);
    todayPollHandle = null;
  }
  if (todayTickHandle) {
    clearInterval(todayTickHandle);
    todayTickHandle = null;
  }
}

async function loadToday() {
  let data;
  try {
    data = await Data.getToday();
  } catch (e) {
    return;
  }
  currentTodayData = data;
  renderToday(data);
}

function tickHeroTimer() {
  if (!currentTodayData || !currentTodayData.running) return;
  const timerEl = document.querySelector(".hero-timer");
  const heroCard = document.querySelector(".hero-card");
  if (!timerEl || !heroCard) return;
  const startMs = new Date(currentTodayData.running.start_time).getTime();
  const elapsed = (Date.now() - startMs) / 1000 + getStreakSeconds(currentTodayData.running.activity_id);
  timerEl.textContent = fmtDuration(elapsed);
  heroCard.classList.toggle("idle", elapsed >= IDLE_THRESHOLD_SECONDS);
}

function renderToday(data) {
  const hero = document.getElementById("todayHero");
  const list = document.getElementById("todayList");
  const heading = document.getElementById("todayListHeading");
  const running = data.running;
  const now = Date.now();

  const signature = todaySignature(data);
  const animate = signature !== lastRenderSignature;
  lastRenderSignature = signature;

  if (data.activities.length === 0) {
    hero.innerHTML = "";
    heading.style.display = "none";
    list.innerHTML = emptyStateHtml("⏱️", "No activities yet", "Add one in the Activities tab to start tracking your time.");
    return;
  }
  heading.style.display = "";

  const runningActivity = running ? data.activities.find((a) => a.id === running.activity_id) : null;
  const others = runningActivity ? data.activities.filter((a) => a.id !== runningActivity.id) : data.activities;
  lastActivityOrder = others.map((a) => a.id);

  // A paused activity that's since started running again (Resume was
  // already clicked) or no longer exists isn't meaningfully "paused".
  let pausedId = getPausedActivityId();
  if (pausedId && (pausedId === runningActivity?.id || !others.some((a) => a.id === pausedId))) {
    pausedId = null;
    setPausedActivityId(null);
  }
  const pausedActivity = pausedId ? others.find((a) => a.id === pausedId) : null;

  // ---- hero (focal point) ----
  if (runningActivity && running) {
    // A genuinely new run (not just the periodic re-poll of the same one)
    // starts tab-switch counting over from zero, and gets a one-time
    // "just started" pop instead of replaying it on every 4s poll.
    const runningKey = `${running.activity_id}|${running.start_time}`;
    const justStarted = runningKey !== tabTrackedRunningKey;
    if (justStarted) {
      tabTrackedRunningKey = runningKey;
      resetTabSwitchTracking();
    }

    const startMs = new Date(running.start_time).getTime();
    // Resuming from a pause starts a brand-new session row (see the
    // pause/resume design note below), which would otherwise make this
    // clock visibly snap back to 0 on resume even though nothing about
    // the work session actually restarted — getStreakSeconds() carries
    // forward how much was already on the clock before the pause.
    const elapsed = (now - startMs) / 1000 + getStreakSeconds(runningActivity.id);
    const isIdle = elapsed >= IDLE_THRESHOLD_SECONDS;
    hero.innerHTML = `
      <div class="hero-card ${isIdle ? "idle" : ""} ${justStarted ? "just-started" : ""}" style="--act-color:${runningActivity.color}">
        <div class="hero-top">
          <span class="live-dot"></span>
          <span class="hero-label">Running now</span>
          ${categoryBadge(runningActivity.category)}
        </div>
        <div class="hero-name">${escapeHtml(runningActivity.name)}</div>
        <div class="hero-timer">${fmtDuration(elapsed)}</div>
        <div class="hero-meta">
          <span>Today: ${fmtDuration(runningActivity.today_seconds)}</span>
          ${isIdle ? `<span class="idle-flag">⚠ 4h+ continuous — take a break?</span>` : ""}
          ${tabSwitchBadgeHtml()}
        </div>
        <div class="hero-actions">
          <button class="hero-pause-btn" data-action="pause">Pause</button>
          <button class="hero-stop-btn" data-action="stop">Stop</button>
        </div>
      </div>`;
    hero.querySelector('[data-action="stop"]').addEventListener("click", stopActivity);
    hero.querySelector('[data-action="pause"]').addEventListener("click", () => pauseActivity(runningActivity.id));
    heading.textContent = "Other activities";
  } else if (pausedActivity) {
    tabTrackedRunningKey = null;
    resetTabSwitchTracking();
    hero.innerHTML = `
      <div class="hero-card paused" style="--act-color:${pausedActivity.color}">
        <div class="hero-top">
          <span class="pause-dot">⏸</span>
          <span class="hero-label">Paused</span>
          ${categoryBadge(pausedActivity.category)}
        </div>
        <div class="hero-name">${escapeHtml(pausedActivity.name)}</div>
        <div class="hero-timer">${fmtDuration(pausedActivity.today_seconds)}</div>
        <div class="hero-meta"><span>Today so far</span></div>
        <div class="hero-actions">
          <button class="hero-resume-btn" data-action="resume">Resume</button>
        </div>
        <button class="hero-discard-link" data-action="discard-pause" type="button">Discard, don't resume</button>
      </div>`;
    hero.querySelector('[data-action="resume"]').addEventListener("click", () => startActivity(pausedActivity.id));
    hero.querySelector('[data-action="discard-pause"]').addEventListener("click", discardPause);
    heading.textContent = "Other activities";
  } else {
    tabTrackedRunningKey = null;
    resetTabSwitchTracking();
    hero.innerHTML = `
      <div class="hero-empty">
        <div class="hero-empty-icon">⏳</div>
        <div class="hero-empty-title">Nothing running</div>
        <div>Start an activity below to begin tracking.</div>
      </div>`;
    heading.textContent = "Activities";
  }

  // ---- compact list of everything else ----
  list.innerHTML = others
    .map((a, idx) => {
      const shortcutNum = idx < 9 ? idx + 1 : null;
      const animStyle = animate ? `--i:${idx}` : "animation:none";
      const isPaused = a.id === pausedId;
      return `
        <div class="activity-card ${isPaused ? "paused" : ""}" style="--act-color:${a.color};${animStyle}" data-id="${a.id}">
          <span class="color-dot"></span>
          <div class="activity-main">
            <div class="activity-name">${categoryBadge(a.category)}${escapeHtml(a.name)}${isPaused ? `<span class="paused-tag">⏸ paused</span>` : ""}${shortcutNum ? `<span class="shortcut-num">${shortcutNum}</span>` : ""}</div>
            <div class="activity-sub">Today: ${fmtDuration(a.today_seconds)}</div>
          </div>
          <button class="${isPaused ? "resume-btn" : "start-btn"}" data-action="${isPaused ? "resume" : "start"}" data-id="${a.id}">${isPaused ? "Resume" : "Start"}</button>
        </div>`;
    })
    .join("");

  list.querySelectorAll('[data-action="start"], [data-action="resume"]').forEach((btn) => {
    btn.addEventListener("click", () => startActivity(btn.dataset.id));
  });
}

// ------------------------------------------------------------- today's timeline
//
// A chronological "from X to Y you did Z" log of today, in the viewer's
// own local clock (fmtClock uses toLocaleTimeString, so it's whatever
// timezone the device is actually set to — no server-side timezone
// handling needed since sessions are stored as naive local timestamps
// in the first place). Entries come pre-clipped to today's boundaries
// and pre-sorted by db.py/localdb.js's getTodayTimeline(). Lives on the
// Report view (not Today) — it's always "today" regardless of whatever
// date range the report picker above it is showing.
async function loadTodayTimelineWidget() {
  let data;
  try {
    data = await Data.getToday();
  } catch (e) {
    return;
  }
  renderTimeline(data.timeline || [], true);
}

function renderTimeline(entries, animate) {
  const el = document.getElementById("todayTimeline");
  if (!el) return;

  if (entries.length === 0) {
    el.innerHTML = `<p class="timeline-empty">Nothing logged yet today.</p>`;
    return;
  }

  el.innerHTML = entries
    .map((e, idx) => {
      const animStyle = animate ? `--i:${idx}` : "animation:none";
      return `
        <div class="timeline-row ${e.ongoing ? "ongoing" : ""}" style="--act-color:${e.color};${animStyle}">
          <div class="timeline-range">
            <span class="timeline-time">${fmtClock(e.start_time)}</span>
            <span class="timeline-arrow">→</span>
            <span class="timeline-time">${e.ongoing ? "now" : fmtClock(e.end_time)}</span>
          </div>
          <div class="timeline-what">
            ${categoryBadge(e.category)}${escapeHtml(e.activity_name)}
            ${e.ongoing ? `<span class="tab-switch-flag">live</span>` : ""}
          </div>
          <div class="timeline-dur">${fmtDuration(e.seconds)}</div>
        </div>`;
    })
    .join("");
}

// ------------------------------------------------------------- pause/resume
//
// Pausing is a normal Stop underneath (a real, complete session — nothing
// half-open, nothing that needs special-casing in sync) plus a locally-
// remembered "this is the one to Resume" marker. Resuming is a normal
// Start on that same activity, which naturally continues the same day's
// total since totals are just the sum of that activity's sessions today.
// The marker is deliberately per-device (localStorage, not synced data) —
// there's genuinely nothing in the data model that says "paused"; it's
// purely "which activity, if any, gets a Resume button instead of Start."
const PAUSED_KEY = "pausedActivityId";
const STREAK_PREFIX = "streakSeconds:";

function getPausedActivityId() {
  try {
    return localStorage.getItem(PAUSED_KEY);
  } catch (e) {
    return null;
  }
}
function setPausedActivityId(id) {
  try {
    if (id) localStorage.setItem(PAUSED_KEY, id);
    else localStorage.removeItem(PAUSED_KEY);
  } catch (e) {
    /* private browsing / storage disabled — pause just won't be remembered */
  }
}

// Pause = Stop under the hood (a real, complete session — see below), and
// Resume = Start, so the live hero clock's own start_time genuinely does
// reset each time you resume. Left alone, that makes the big number visibly
// snap back to 0 on every resume, which reads as "Pause is just Stop" even
// though the *total* is correct behind the scenes. streakSeconds carries
// the pre-pause elapsed time forward so the displayed clock keeps counting
// through a pause/resume instead of restarting — it's purely a display
// value, never written to a session or synced; a real Stop clears it.
function getStreakSeconds(activityId) {
  try {
    return Number(localStorage.getItem(STREAK_PREFIX + activityId)) || 0;
  } catch (e) {
    return 0;
  }
}
function setStreakSeconds(activityId, seconds) {
  try {
    if (seconds > 0) localStorage.setItem(STREAK_PREFIX + activityId, String(seconds));
    else localStorage.removeItem(STREAK_PREFIX + activityId);
  } catch (e) {
    /* private browsing / storage disabled — clock just won't carry over a pause */
  }
}

async function startActivity(id) {
  // Resuming the activity that's currently paused keeps its accumulated
  // streak; starting anything else (including this same activity after a
  // real Stop, which already cleared its streak) begins from a clean 0.
  const isResume = id === getPausedActivityId();
  if (!isResume) setStreakSeconds(id, 0);
  await Data.startTimer(id);
  // Only clear the paused marker when it's the paused activity itself
  // being resumed — starting a *different* activity while something else
  // is paused shouldn't silently un-pause it (that's the whole point of
  // pausing freeing up the running slot: the paused one is still waiting
  // to be resumed later).
  if (isResume) setPausedActivityId(null);
  loadToday();
}
async function stopActivity() {
  // Stops whichever activity is currently running — never the same one
  // that's paused (paused implies not running), so this has no business
  // touching some *other* activity's paused marker.
  if (currentTodayData?.running) setStreakSeconds(currentTodayData.running.activity_id, 0);
  await Data.stopTimer();
  loadToday();
}
async function pauseActivity(id) {
  if (currentTodayData?.running) {
    const startMs = new Date(currentTodayData.running.start_time).getTime();
    const segmentElapsed = (Date.now() - startMs) / 1000;
    setStreakSeconds(id, getStreakSeconds(id) + segmentElapsed);
  }
  await Data.stopTimer();
  setPausedActivityId(id);
  loadToday();
}
function discardPause() {
  const id = getPausedActivityId();
  if (id) setStreakSeconds(id, 0);
  setPausedActivityId(null);
  loadToday();
}

function emptyStateHtml(icon, title, sub) {
  return `
    <div class="empty-state">
      <div class="empty-state-icon">${icon}</div>
      <div class="empty-state-title">${escapeHtml(title)}</div>
      ${sub ? `<div class="empty-state-sub">${escapeHtml(sub)}</div>` : ""}
    </div>`;
}

function escapeHtml(s) {
  const div = document.createElement("div");
  div.textContent = s;
  return div.innerHTML;
}

// ------------------------------------------------------------- toasts

function showToast(message, { type = "info", icon } = {}) {
  const stack = document.getElementById("toastStack");
  if (!stack) return;
  const defaultIcon = { success: "✓", error: "!" }[type];
  const shownIcon = icon || defaultIcon;
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.innerHTML = `${shownIcon ? `<span class="toast-icon">${shownIcon}</span>` : ""}<span>${escapeHtml(message)}</span>`;
  const remove = () => {
    el.classList.add("leaving");
    el.addEventListener("animationend", () => el.remove(), { once: true });
  };
  el.addEventListener("click", remove);
  stack.appendChild(el);
  setTimeout(remove, type === "error" ? 5000 : 3200);
}

// ------------------------------------------------------ category picker

// Builds a segmented icon+label picker inside `container` and keeps
// `container.dataset.value` as the selected category. Used by the Add
// Activity form; a plain <select> is used in the manage list instead,
// since a full picker per row would crowd that layout.
function renderCategoryPicker(container, selected) {
  container.dataset.value = selected || DEFAULT_CATEGORY;
  container.innerHTML = CATEGORIES.map(
    (cat) => `
      <button type="button" class="category-option" data-category="${cat}" style="--cat-color:${CATEGORY_META[cat].color}">
        <span class="category-icon">${CATEGORY_META[cat].icon}</span>${CATEGORY_META[cat].label}
      </button>`
  ).join("");
  const sync = () => {
    container.querySelectorAll(".category-option").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.category === container.dataset.value);
    });
  };
  container.querySelectorAll(".category-option").forEach((btn) => {
    btn.addEventListener("click", () => {
      container.dataset.value = btn.dataset.category;
      sync();
    });
  });
  sync();
}

function categoryBadge(category) {
  const meta = CATEGORY_META[category] || CATEGORY_META[DEFAULT_CATEGORY];
  return `<span class="category-badge" title="${meta.label}" style="--cat-color:${meta.color}">${meta.icon}</span>`;
}

// ----------------------------------------------------- keyboard shortcuts

document.addEventListener("keydown", (e) => {
  const tag = (e.target.tagName || "").toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return;
  if (document.getElementById("view-today").classList.contains("active") === false) return;

  if (e.key >= "1" && e.key <= "9") {
    const idx = Number(e.key) - 1;
    const id = lastActivityOrder[idx];
    if (id) startActivity(id);
  } else if (e.key === "0" || e.key === "Escape") {
    stopActivity();
  }
});

// ------------------------------------------------------------- history

function defaultRange() {
  const end = new Date();
  const start = new Date();
  start.setDate(start.getDate() - 6);
  return { start: isoDate(start), end: isoDate(end) };
}

function initRangeInputs() {
  const { start, end } = defaultRange();
  document.getElementById("histStart").value = start;
  document.getElementById("histEnd").value = end;
  document.getElementById("repStart").value = start;
  document.getElementById("repEnd").value = end;
}

document.getElementById("histLoad").addEventListener("click", () => {
  clearActiveChip("histRangeChips");
  loadHistory();
});
document.getElementById("repLoad").addEventListener("click", () => {
  clearActiveChip("repRangeChips");
  loadReport();
});

function clearActiveChip(containerId) {
  document.getElementById(containerId).querySelectorAll(".range-chip").forEach((c) => c.classList.remove("active"));
}

function computeRangeChip(rangeKey) {
  const end = new Date();
  let start;
  if (rangeKey === "month") {
    start = new Date(end.getFullYear(), end.getMonth(), 1);
  } else {
    start = new Date();
    start.setDate(start.getDate() - (Number(rangeKey) - 1));
  }
  return { start: isoDate(start), end: isoDate(end) };
}

// Quick-select date range chips (Today/7/14/30 days, This month) — set
// both inputs and load in one tap instead of hand-picking two dates.
function initRangeChips() {
  document.querySelectorAll(".range-chips").forEach((container) => {
    const target = container.dataset.target; // "hist" or "rep"
    const startInput = document.getElementById(`${target}Start`);
    const endInput = document.getElementById(`${target}End`);
    const loadFn = target === "hist" ? loadHistory : loadReport;
    container.querySelectorAll(".range-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        const { start, end } = computeRangeChip(chip.dataset.range);
        startInput.value = start;
        endInput.value = end;
        container.querySelectorAll(".range-chip").forEach((c) => c.classList.toggle("active", c === chip));
        loadFn();
      });
    });
    // Default range (last 7 days) starts pre-selected.
    const sevenDayChip = container.querySelector('[data-range="7"]');
    if (sevenDayChip) sevenDayChip.classList.add("active");
  });
}

async function loadHistory() {
  const start = document.getElementById("histStart").value;
  const end = document.getElementById("histEnd").value;
  const data = await Data.getHistory(start, end);
  renderHistorySummary(data);
  renderHistoryLegend(data);
  renderHistoryChart(data);
  renderHistoryTable(data);
}

function renderHistorySummary(data) {
  const el = document.getElementById("histSummary");
  const dayTotals = data.days.map((day) => ({
    date: day.date,
    total: Object.values(day.totals).reduce((a, b) => a + b, 0),
  }));
  const grandTotal = dayTotals.reduce((a, d) => a + d.total, 0);
  if (grandTotal === 0) {
    el.innerHTML = "";
    return;
  }
  const busiest = dayTotals.reduce((max, d) => (d.total > max.total ? d : max), dayTotals[0]);
  el.innerHTML = `
    <div class="summary-chip">
      <div class="label">Total in range</div>
      <div class="value">${fmtDuration(grandTotal)}</div>
    </div>
    <div class="summary-chip">
      <div class="label">Busiest day</div>
      <div class="value">${fmtDayLabel(busiest.date)} · ${fmtDuration(busiest.total)}</div>
    </div>`;
}

function renderHistoryLegend(data) {
  const legend = document.getElementById("histLegend");
  if (data.activities.length === 0) {
    legend.innerHTML = "";
    return;
  }
  legend.innerHTML = data.activities
    .map(
      (a) => `<span class="legend-item" style="--act-color:${a.color}"><span class="color-dot"></span>${escapeHtml(a.name)}</span>`
    )
    .join("");
}

function renderHistoryChart(data) {
  const chart = document.getElementById("histChart");
  if (data.activities.length === 0) {
    chart.innerHTML = emptyStateHtml("📊", "Nothing tracked here yet", "Time you log will show up as a chart once there's something in this date range.");
    return;
  }
  const dayTotals = data.days.map((day) =>
    Object.values(day.totals).reduce((a, b) => a + b, 0)
  );
  const maxTotal = Math.max(1, ...dayTotals);

  chart.innerHTML = data.days
    .map((day) => {
      const segs = data.activities
        .map((act) => {
          const secs = day.totals[String(act.id)] || 0;
          if (secs <= 0) return "";
          const pct = (secs / maxTotal) * 100;
          return `<div class="chart-seg" data-target="${pct}" style="background:${act.color}" title="${escapeHtml(act.name)}: ${fmtDuration(secs)}"></div>`;
        })
        .join("");
      const { day: dayName, date: dateNum } = fmtDayLabelParts(day.date);
      return `
        <div class="chart-col-wrap">
          <div class="chart-col">${segs}</div>
          <div class="chart-col-label">
            <span class="chart-col-day">${dayName}</span>
            <span class="chart-col-date">${dateNum}</span>
          </div>
        </div>`;
    })
    .join("");

  animateFillsIn(chart, ".chart-seg[data-target]", "height");
}

// Grow bar-style elements from 0 to their target size on insertion. Two
// rAFs are used so the browser paints the 0-size state first — setting
// the final value in the same tick would skip the CSS transition.
function animateFillsIn(root, selector, prop) {
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      root.querySelectorAll(selector).forEach((el) => {
        el.style[prop] = `${el.dataset.target}%`;
      });
    });
  });
}

// ---------------------------------------------------------- donut chart

// Builds a ring chart (SVG stroke-dasharray technique) + a matching
// legend for a set of {label, color, value} segments, with a center
// label. Returns HTML; call animateDonutIn(root) after inserting it so
// the ring draws in rather than appearing instantly.
function buildDonutChart(segments, centerTotal, centerCaption) {
  const size = 168;
  const sw = 22;
  const r = (size - sw) / 2;
  const c = size / 2;
  const circumference = 2 * Math.PI * r;
  const total = segments.reduce((a, s) => a + s.value, 0) || 1;

  let acc = 0;
  const arcs = segments
    .map((s, i) => {
      const frac = s.value / total;
      const dash = frac * circumference;
      const gap = circumference - dash;
      const offset = -acc * circumference;
      acc += frac;
      return `<circle class="donut-arc" style="--i:${i}" cx="${c}" cy="${c}" r="${r}" fill="none"
        stroke="${s.color}" stroke-width="${sw}" stroke-linecap="${segments.length > 1 ? "butt" : "round"}"
        stroke-dashoffset="${offset}" data-dash="${dash}" data-gap="${gap}"
        transform="rotate(-90 ${c} ${c})"><title>${escapeHtml(s.label)}</title></circle>`;
    })
    .join("");

  const legend = segments
    .map(
      (s) => `
      <div class="donut-legend-row">
        <span class="donut-legend-swatch" style="--cat-color:${s.color}"></span>
        <span class="donut-legend-name">${escapeHtml(s.label)}</span>
        <span class="donut-legend-figure">${s.pctLabel}</span>
      </div>`
    )
    .join("");

  return `
    <div class="donut-block">
      <div class="donut-wrap" style="width:${size}px;height:${size}px">
        <svg class="donut-chart" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}">
          <circle class="donut-track" cx="${c}" cy="${c}" r="${r}" fill="none" stroke="var(--surface-2)" stroke-width="${sw}"></circle>
          ${arcs}
        </svg>
        <div class="donut-center">
          <div class="donut-total">${centerTotal}</div>
          <div class="donut-caption">${centerCaption}</div>
        </div>
      </div>
      <div class="donut-legend">${legend}</div>
    </div>`;
}

function animateDonutIn(root) {
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      root.querySelectorAll(".donut-arc").forEach((el) => {
        el.style.strokeDasharray = `${el.dataset.dash} ${el.dataset.gap}`;
      });
    });
  });
}

function renderHistoryTable(data) {
  const table = document.getElementById("histTable");
  lastHistoryData = data; // so a cell click can look up the activity's name/color for the edit modal
  if (data.activities.length === 0) {
    table.innerHTML = "";
    return;
  }
  const head = `<tr><th>Date</th>${data.activities.map((a) => `<th>${escapeHtml(a.name)}</th>`).join("")}<th>Total</th></tr>`;
  const rows = data.days
    .map((day) => {
      let dayTotal = 0;
      const cells = data.activities
        .map((a) => {
          const secs = day.totals[String(a.id)] || 0;
          dayTotal += secs;
          return `<td class="hist-cell-editable" data-activity-id="${a.id}" data-date="${day.date}">${secs > 0 ? fmtDuration(secs) : "–"}</td>`;
        })
        .join("");
      return `<tr><td>${fmtDayLabel(day.date)}</td>${cells}<td>${fmtDuration(dayTotal)}</td></tr>`;
    })
    .join("");

  table.innerHTML = `${head}${rows}`;
  table.querySelectorAll(".hist-cell-editable").forEach((td) => {
    td.addEventListener("click", () => openDayEditModal(td.dataset.activityId, td.dataset.date));
  });
}

// ---------------------------------------------------- session edit modal
//
// One reusable overlay/panel (#modalOverlay in index.html) drives two
// flows:
//   - openDayEditModal(activityId, date): tapping a History table cell —
//     lists + edits that (activity, day)'s sessions, with an inline
//     mini-form to add another session on the same day.
//   - openAddSessionModal(): the generic "+ Add session" entry point — a
//     full form (activity/date/start/end) for backdating something
//     forgotten entirely, not tied to a cell already on screen.
// Both save through Data.createSession/updateSession/deleteSession like
// any other session write — no special-casing, so edited or manually
// added sessions sync exactly like normal completed ones.

// datetime-local inputs use "YYYY-MM-DDTHH:MM" (no seconds); stored
// sessions are naive local ISO strings already in that same shape plus
// seconds ("YYYY-MM-DDTHH:MM:SS") — no timezone conversion needed either
// way, just padding.
function toDatetimeLocalValue(iso) {
  return iso ? iso.slice(0, 16) : "";
}
function fromDatetimeLocalValue(v) {
  if (!v) return null;
  return v.length === 16 ? `${v}:00` : v;
}

function openModal(title, bodyHtml) {
  document.getElementById("modalTitle").textContent = title;
  document.getElementById("modalBody").innerHTML = bodyHtml;
  document.getElementById("modalOverlay").hidden = false;
}
function closeModal() {
  document.getElementById("modalOverlay").hidden = true;
  document.getElementById("modalBody").innerHTML = "";
}
function initModal() {
  document.getElementById("modalClose").addEventListener("click", closeModal);
  document.getElementById("modalOverlay").addEventListener("click", (e) => {
    if (e.target.id === "modalOverlay") closeModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !document.getElementById("modalOverlay").hidden) closeModal();
  });
  document.getElementById("addSessionBtn").addEventListener("click", openAddSessionModal);
}

async function openDayEditModal(activityId, date) {
  const activity = (lastHistoryData?.activities || []).find((a) => String(a.id) === String(activityId));
  openModal(activity ? `${activity.name} — ${fmtDayLabel(date)}` : fmtDayLabel(date), `<div id="dayEditBody"></div>`);
  await refreshDayEditModal(activityId, date);
}

async function refreshDayEditModal(activityId, date) {
  const body = document.getElementById("dayEditBody");
  if (!body) return; // modal got closed before this resolved
  let sessions;
  try {
    sessions = await Data.getSessionsForDay(activityId, date);
  } catch (e) {
    body.innerHTML = `<p class="session-error">Couldn't load sessions.</p>`;
    return;
  }

  const rowsHtml = sessions.length
    ? sessions
        .map(
          (s) => `
      <div class="session-row" data-session-id="${s.id}">
        <div class="session-fields">
          <label>Start<input type="datetime-local" class="session-start" value="${toDatetimeLocalValue(s.start_time)}"></label>
          <label>End<input type="datetime-local" class="session-end" value="${toDatetimeLocalValue(s.end_time)}"></label>
        </div>
        <div class="session-row-actions">
          <button type="button" class="session-save-btn" data-action="save-existing">Save</button>
          <button type="button" class="session-delete-btn" data-action="delete">Delete</button>
        </div>
      </div>`
        )
        .join("")
    : `<p class="session-empty">No sessions logged this day yet.</p>`;

  body.innerHTML = `
    ${rowsHtml}
    <div class="add-session-inline">
      <p class="add-session-inline-title">Add another session this day</p>
      <div class="session-row">
        <div class="session-fields">
          <label>Start<input type="datetime-local" class="session-start" value="${date}T09:00"></label>
          <label>End<input type="datetime-local" class="session-end" value="${date}T10:00"></label>
        </div>
        <div class="session-row-actions">
          <button type="button" class="session-save-btn" data-action="create">Add</button>
        </div>
      </div>
    </div>`;

  // IndexedDB's autoincrement keys are numbers — dataset attributes are
  // always strings, and a string "5" doesn't match a stored key 5 (get/
  // delete on a mismatched type just silently no-ops rather than erroring),
  // so every session id read back off the DOM has to be coerced before
  // it's handed to Data.*Session.
  body.querySelectorAll('[data-action="save-existing"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      const row = btn.closest(".session-row");
      const start = fromDatetimeLocalValue(row.querySelector(".session-start").value);
      const end = fromDatetimeLocalValue(row.querySelector(".session-end").value);
      saveSessionEdit(() => Data.updateSession(Number(row.dataset.sessionId), { start_time: start, end_time: end }), activityId, date);
    });
  });
  body.querySelectorAll('[data-action="delete"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      if (!confirm("Delete this session? This can't be undone.")) return;
      const row = btn.closest(".session-row");
      saveSessionEdit(() => Data.deleteSession(Number(row.dataset.sessionId)), activityId, date);
    });
  });
  const createBtn = body.querySelector('[data-action="create"]');
  if (createBtn) {
    createBtn.addEventListener("click", () => {
      const row = createBtn.closest(".session-row");
      const start = fromDatetimeLocalValue(row.querySelector(".session-start").value);
      const end = fromDatetimeLocalValue(row.querySelector(".session-end").value);
      saveSessionEdit(() => Data.createSession({ activity_id: activityId, start_time: start, end_time: end }), activityId, date);
    });
  }
}

// Shared save path for every mutation in the day-edit modal: run it,
// surface the exact server/local-db message on failure (bad range, dedup
// collision, editing a still-running session all come back this way), and
// on success refresh the modal's own list plus whatever's on screen
// behind it (History table/chart, and Today if the edited day is today).
async function saveSessionEdit(action, activityId, date) {
  try {
    await action();
  } catch (e) {
    showToast(e.message || "Couldn't save that session.", { type: "error" });
    return;
  }
  showToast("Saved.", { type: "success", icon: "✓" });
  await refreshDayEditModal(activityId, date);
  loadHistory();
  if (date === isoDate(new Date())) loadToday();
}

async function openAddSessionModal() {
  let activities;
  try {
    activities = await Data.listActivities(true);
  } catch (e) {
    activities = [];
  }
  if (activities.length === 0) {
    showToast("Add an activity first.", { type: "error" });
    return;
  }
  const today = isoDate(new Date());
  const options = activities
    .map((a) => `<option value="${a.id}">${escapeHtml(a.name)}${a.archived ? " (archived)" : ""}</option>`)
    .join("");
  openModal(
    "Add session",
    `
    <div class="session-row">
      <div class="session-fields">
        <label>Activity<select id="addSessionActivity">${options}</select></label>
        <label>Date<input type="date" id="addSessionDate" value="${today}"></label>
        <label>Start<input type="datetime-local" id="addSessionStart" value="${today}T09:00"></label>
        <label>End<input type="datetime-local" id="addSessionEnd" value="${today}T10:00"></label>
      </div>
    </div>
    <p id="addSessionError" class="session-error"></p>
    <button type="button" id="addSessionSave" class="session-save-btn" style="width:100%;margin-top:var(--space-3)">Add session</button>`
  );

  // Keep the start/end time-of-day but move it onto whichever date is
  // picked, so switching the date field doesn't silently leave the
  // start/end pickers pointed at today.
  document.getElementById("addSessionDate").addEventListener("change", (e) => {
    const d = e.target.value;
    const startEl = document.getElementById("addSessionStart");
    const endEl = document.getElementById("addSessionEnd");
    startEl.value = `${d}T${startEl.value.slice(11) || "09:00"}`;
    endEl.value = `${d}T${endEl.value.slice(11) || "10:00"}`;
  });

  document.getElementById("addSessionSave").addEventListener("click", async () => {
    const activityId = document.getElementById("addSessionActivity").value;
    const dateVal = document.getElementById("addSessionDate").value;
    const start = fromDatetimeLocalValue(document.getElementById("addSessionStart").value);
    const end = fromDatetimeLocalValue(document.getElementById("addSessionEnd").value);
    const errEl = document.getElementById("addSessionError");
    errEl.textContent = "";
    try {
      await Data.createSession({ activity_id: activityId, start_time: start, end_time: end });
    } catch (e) {
      errEl.textContent = e.message || "Couldn't save that session.";
      return;
    }
    showToast("Session added.", { type: "success", icon: "✓" });
    closeModal();
    loadHistory();
    if (dateVal === today) loadToday();
  });
}

// -------------------------------------------------------------- report

async function loadReport() {
  const start = document.getElementById("repStart").value;
  const end = document.getElementById("repEnd").value;
  const data = await Data.getReport(start, end);
  renderReport(data);
}

function renderReport(data) {
  const body = document.getElementById("reportBody");
  if (data.total_seconds === 0) {
    body.innerHTML = emptyStateHtml("🧾", "No report to show", "Pick a range with some tracked time, or log a session first.");
    return;
  }

  const longest = data.longest_session;
  const longestHtml = longest
    ? `${escapeHtml(longest.activity_name)} — ${fmtDuration(longest.seconds)}
       <div class="sub">${fmtClock(longest.start_time)} – ${longest.ongoing ? "now" : fmtClock(longest.end_time)}</div>`
    : "–";

  const breakdownHtml = data.breakdown
    .map(
      (b) => `
      <div class="breakdown-row" style="--act-color:${b.color}">
        <div class="breakdown-label">
          <span class="name"><span class="color-dot"></span>${escapeHtml(b.name)}</span>
          <span class="figure">${fmtDuration(b.seconds)} · ${b.pct.toFixed(1)}%</span>
        </div>
        <div class="breakdown-bar-track">
          <div class="breakdown-bar-fill" data-target="${b.pct}"></div>
        </div>
      </div>`
    )
    .join("");

  const donutHtml = buildDonutChart(
    (data.category_breakdown || []).map((c) => ({
      label: `${c.icon} ${c.label}`,
      color: c.color,
      value: c.seconds,
      pctLabel: `${fmtDuration(c.seconds)} · ${c.pct.toFixed(1)}%`,
    })),
    fmtDuration(data.total_seconds),
    "total"
  );

  body.innerHTML = `
    <div class="report-stat" style="--i:0">
      <div class="label">Total time tracked</div>
      <div class="value">${fmtDuration(data.total_seconds)}</div>
    </div>
    <div class="report-stat" style="--i:1;--act-color:${data.top_activity ? data.top_activity.color : "var(--accent)"}">
      <div class="label">Top activity</div>
      <div class="value">${data.top_activity ? escapeHtml(data.top_activity.name) : "–"}</div>
    </div>
    <div class="report-stat" style="--i:2;--act-color:${longest ? longest.color : "var(--accent)"}">
      <div class="label">Longest single session</div>
      <div class="value" style="font-size:1.05rem;">${longestHtml}</div>
    </div>
    <div class="report-stat" style="--i:3">
      <div class="label" style="margin-bottom:16px;">By category</div>
      ${donutHtml}
    </div>
    <div class="report-stat" style="--i:4">
      <div class="label" style="margin-bottom:12px;">Breakdown</div>
      ${breakdownHtml}
    </div>`;

  animateFillsIn(body, ".breakdown-bar-fill[data-target]", "width");
  animateDonutIn(body);
}

// ----------------------------------------------------------- activities

const newActivityCategoryPicker = document.getElementById("newActivityCategoryPicker");
renderCategoryPicker(newActivityCategoryPicker, DEFAULT_CATEGORY);

document.getElementById("addActivityForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const nameInput = document.getElementById("newActivityName");
  const colorInput = document.getElementById("newActivityColor");
  const name = nameInput.value.trim();
  if (!name) return;
  const category = newActivityCategoryPicker.dataset.value;
  await Data.createActivity({ name, color: colorInput.value, category });
  nameInput.value = "";
  renderCategoryPicker(newActivityCategoryPicker, DEFAULT_CATEGORY);
  loadActivityManageList();
  showToast(`Added "${name}"`, { type: "success" });
});

async function loadActivityManageList() {
  const activities = await Data.listActivities(true);
  const list = document.getElementById("activityManageList");
  if (activities.length === 0) {
    list.innerHTML = emptyStateHtml("📝", "No activities yet", "Use the form above to create your first one.");
    return;
  }
  list.innerHTML = activities
    .map(
      (a, idx) => `
      <div class="manage-row ${a.archived ? "archived" : ""}" style="--act-color:${a.color};--i:${idx}" data-id="${a.id}">
        <input type="color" value="${a.color}" data-field="color">
        <input type="text" value="${escapeHtml(a.name)}" data-field="name" maxlength="60">
        <select data-field="category" class="category-select" style="--cat-color:${CATEGORY_META[a.category || DEFAULT_CATEGORY].color}">
          ${CATEGORIES.map(
            (cat) => `<option value="${cat}" ${cat === (a.category || DEFAULT_CATEGORY) ? "selected" : ""}>${CATEGORY_META[cat].icon} ${CATEGORY_META[cat].label}</option>`
          ).join("")}
        </select>
        <button data-action="save">Save</button>
        <button data-action="toggle-archive">${a.archived ? "Unarchive" : "Archive"}</button>
        <button data-action="delete" class="delete-btn" data-name="${escapeHtml(a.name)}">Delete</button>
      </div>`
    )
    .join("");

  list.querySelectorAll(".category-select").forEach((sel) => {
    sel.addEventListener("change", () => {
      sel.style.setProperty("--cat-color", CATEGORY_META[sel.value].color);
    });
  });

  list.querySelectorAll('[data-action="save"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      const row = btn.closest(".manage-row");
      const id = row.dataset.id;
      const name = row.querySelector('[data-field="name"]').value.trim();
      const color = row.querySelector('[data-field="color"]').value;
      const category = row.querySelector('[data-field="category"]').value;
      if (!name) return;
      await Data.updateActivity(id, { name, color, category });
      loadActivityManageList();
      loadToday();
    });
  });
  list.querySelectorAll('[data-action="toggle-archive"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      const row = btn.closest(".manage-row");
      const id = row.dataset.id;
      const archived = row.classList.contains("archived");
      await Data.updateActivity(id, { archived: !archived });
      loadActivityManageList();
      loadToday();
      showToast(archived ? "Unarchived" : "Archived", { type: "success" });
    });
  });
  list.querySelectorAll('[data-action="delete"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      const row = btn.closest(".manage-row");
      const id = row.dataset.id;
      const name = btn.dataset.name;
      if (!confirm(`Delete "${name}" and all of its tracked time? This can't be undone.`)) return;
      await Data.deleteActivity(id);
      loadActivityManageList();
      loadToday();
      showToast(`Deleted "${name}"`, { type: "success" });
    });
  });
}

// ------------------------------------------------------------------ sync

function fmtRelativeTime(iso) {
  if (!iso) return "never";
  const secs = (Date.now() - new Date(iso).getTime()) / 1000;
  if (secs < 60) return "just now";
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}

async function refreshSyncStatus() {
  const statusEl = document.getElementById("syncStatus");
  const lastSync = await Sync.getLastSyncTime();
  statusEl.textContent = lastSync ? `Local · synced ${fmtRelativeTime(lastSync)}` : "Local · never synced";
}

// Explicit, per-browser override for which data layer this device uses —
// see the LOCAL_MODE comment above for why the hostname alone can't be
// trusted once the laptop's own browser is also reached via a LAN/
// Tailscale address instead of literally "localhost".
function initDeviceModeBtn() {
  const btn = document.getElementById("deviceModeBtn");
  const text = document.getElementById("deviceModeText");
  const render = () => {
    text.textContent = LOCAL_MODE ? "Local" : "Live";
    btn.title = LOCAL_MODE
      ? "This device keeps its own offline copy (IndexedDB). Click to mark it Live instead — talks straight to this server, for the laptop running it."
      : "This device talks straight to this server (live). Click to mark it Local instead — an offline copy for a phone/other device, synced manually.";
  };
  render();
  btn.addEventListener("click", () => {
    const next = LOCAL_MODE ? "live" : "local";
    const ok = confirm(
      `Mark this device as ${next === "live" ? "Live (talks straight to this server)" : "Local (its own offline copy, synced manually)"}?\n\n` +
        "This is a per-browser setting, not app data — it doesn't sync between devices. The page will reload to apply it."
    );
    if (!ok) return;
    try {
      localStorage.setItem(DEVICE_MODE_KEY, next);
    } catch (e) {
      alert("Couldn't save this — your browser is blocking local storage.");
      return;
    }
    location.reload();
  });
}

function initSyncBar() {
  const bar = document.getElementById("syncBar");
  if (!LOCAL_MODE) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  refreshSyncStatus();

  document.getElementById("syncNowBtn").addEventListener("click", async () => {
    const btn = document.getElementById("syncNowBtn");
    const statusEl = document.getElementById("syncStatus");
    btn.disabled = true;
    btn.textContent = "Syncing…";
    const result = await Sync.syncNow();
    statusEl.textContent = result.message;
    btn.disabled = false;
    btn.textContent = "Sync now";
    showToast(result.message, { type: result.ok ? "success" : "error", icon: result.ok ? "🔄" : undefined });
    // Refresh whatever's currently on screen in case sync pulled in
    // something new (another activity, sessions logged elsewhere, etc).
    loadToday();
    setTimeout(refreshSyncStatus, 4000);
  });

  document.getElementById("syncSettingsBtn").addEventListener("click", async () => {
    const currentUrl = await Sync.getSyncUrl();
    const nextUrl = prompt(
      "Laptop address to sync with (LAN or Tailscale — whichever is reachable right now):",
      currentUrl
    );
    if (nextUrl && nextUrl.trim()) await Sync.setSyncUrl(nextUrl);

    // The cookie from logging in on one address isn't sent to a
    // different address for the same server (browsers never share
    // cookies across origins) — the password lets Sync work regardless
    // of which address you're using at the time.
    const currentPassword = await Sync.getSyncPassword();
    const nextPassword = prompt(
      "Laptop password (used only for Sync, stored on this phone):",
      currentPassword
    );
    if (nextPassword !== null) await Sync.setSyncPassword(nextPassword);
  });
}

// ------------------------------------------------------------------ init

// Ask the browser to treat the local copy (IndexedDB + the cached app
// shell) as persistent storage rather than something it can silently
// evict under storage pressure — the whole point of the phone copy is
// that it's still there with zero connectivity, so it shouldn't quietly
// disappear. Best-effort: not supported everywhere, and the browser can
// still say no, but it can only help.
if (LOCAL_MODE && navigator.storage && navigator.storage.persist) {
  navigator.storage.persist().catch(() => {});
}

initRangeInputs();
initRangeChips();
initDeviceModeBtn();
initSyncBar();
initModal();
switchView("today");
