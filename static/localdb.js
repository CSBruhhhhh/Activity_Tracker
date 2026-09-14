// Offline data engine — IndexedDB mirror of db.py/app.py, used whenever
// the app is running as the installed/local (phone) experience. Every
// function here returns the exact same JSON shape as the matching REST
// endpoint, so app.js's rendering code doesn't need to know or care
// which backend it's talking to.
//
// Schema (db "activity-tracker", version 1):
//   activities: keyPath "id" (UUID string)
//   sessions:   keyPath "id" (local autoincrement — never compared across
//               devices; sync de-dupes sessions by (activity_id, start_time)
//               instead, enforced here via a unique index)
//   meta:       keyPath "key" — small settings (sync URL, last sync time)
"use strict";

const LocalDB = (() => {
  const DB_NAME = "activity-tracker";
  const DB_VERSION = 1;
  const IDLE_THRESHOLD_SECONDS = 4 * 3600;

  const COLOR_PALETTE = [
    "#4f8ff7", "#f76c6c", "#5ec98f", "#f7b84f", "#a06cf7",
    "#37c6c0", "#f76ca0", "#8bc34a", "#ff9a4f", "#6c7bf7",
  ];

  // Mirrors db.py's CATEGORIES/CATEGORY_META exactly — fixed set, not
  // user-extensible, so the offline engine can hardcode it rather than
  // needing a network round trip just to know what a category looks like.
  const CATEGORIES = ["study", "entertainment", "rest", "basic_needs"];
  const DEFAULT_CATEGORY = "study";
  const CATEGORY_META = {
    study: { label: "Study", icon: "\u{1F4DA}", color: "#8ab4f8" },
    entertainment: { label: "Entertainment", icon: "\u{1F3AE}", color: "#f28b82" },
    rest: { label: "Rest", icon: "\u{1F319}", color: "#81c995" },
    basic_needs: { label: "Basic Needs", icon: "\u{1F37D}️", color: "#fdd663" },
  };

  function cleanCategory(category) {
    return CATEGORIES.includes(category) ? category : DEFAULT_CATEGORY;
  }

  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("activities")) {
          db.createObjectStore("activities", { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains("sessions")) {
          const store = db.createObjectStore("sessions", { keyPath: "id", autoIncrement: true });
          store.createIndex("dedup", ["activity_id", "start_time"], { unique: true });
        }
        if (!db.objectStoreNames.contains("meta")) {
          db.createObjectStore("meta", { keyPath: "key" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  function tx(storeNames, mode) {
    return open().then((db) => db.transaction(storeNames, mode));
  }

  function reqToPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function getAll(storeName) {
    return tx([storeName], "readonly").then((t) => reqToPromise(t.objectStore(storeName).getAll()));
  }

  // ------------------------------------------------------------ helpers

  function isoFromDate(d) {
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function nowIso() {
    return isoFromDate(new Date());
  }

  function toDateStr(d) {
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  function parseIso(s) {
    return new Date(s);
  }

  function uuid() {
    if (crypto.randomUUID) return crypto.randomUUID();
    // Fallback for non-secure contexts (shouldn't happen — HTTPS is required
    // for the service worker anyway, but keeps this module independently safe).
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  // Splits [start, end) into per-calendar-day chunks — mirrors
  // db.split_session_by_day exactly (same semantics, midnight-local).
  function splitSessionByDay(start, end) {
    if (end <= start) return [];
    const chunks = [];
    let cur = start;
    while (cur < end) {
      const nextMidnight = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + 1, 0, 0, 0, 0);
      const chunkEnd = end < nextMidnight ? end : nextMidnight;
      chunks.push([toDateStr(cur), (chunkEnd - cur) / 1000]);
      cur = chunkEnd;
    }
    return chunks;
  }

  function dateStrAdd(dateStr, days) {
    const d = new Date(dateStr + "T00:00:00");
    d.setDate(d.getDate() + days);
    return toDateStr(d);
  }

  // ---------------------------------------------------------- activities

  async function nextAutoColor() {
    const activities = await getAll("activities");
    return COLOR_PALETTE[activities.length % COLOR_PALETTE.length];
  }

  function sortByCreatedAt(list) {
    return [...list].sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
  }

  async function listActivities(includeArchived) {
    const all = sortByCreatedAt(await getAll("activities"));
    return includeArchived ? all : all.filter((a) => !a.archived);
  }

  async function getActivity(id) {
    const t = await tx(["activities"], "readonly");
    return (await reqToPromise(t.objectStore("activities").get(id))) || null;
  }

  async function putActivity(activity) {
    const t = await tx(["activities"], "readwrite");
    t.objectStore("activities").put(activity);
    return new Promise((resolve, reject) => {
      t.oncomplete = () => resolve(activity);
      t.onerror = () => reject(t.error);
    });
  }

  async function createActivity({ name, color, category }) {
    const activity = {
      id: uuid(),
      name: (name || "").trim(),
      color: color || (await nextAutoColor()),
      category: cleanCategory(category),
      archived: false,
      created_at: nowIso(),
      synced: false,
    };
    return putActivity(activity);
  }

  async function updateActivity(id, { name, color, archived, category } = {}) {
    const existing = await getActivity(id);
    if (!existing) return null;
    if (name !== undefined && name !== null) existing.name = name.trim();
    if (color !== undefined && color !== null) existing.color = color;
    if (archived !== undefined && archived !== null) existing.archived = !!archived;
    if (category !== undefined && category !== null) existing.category = cleanCategory(category);
    return putActivity(existing);
  }

  async function deleteActivity(id) {
    const sessions = await getAll("sessions");
    const t = await tx(["activities", "sessions"], "readwrite");
    t.objectStore("activities").delete(id);
    const sessionStore = t.objectStore("sessions");
    sessions.filter((s) => s.activity_id === id).forEach((s) => sessionStore.delete(s.id));
    return new Promise((resolve, reject) => {
      t.oncomplete = () => resolve({ deleted: true });
      t.onerror = () => reject(t.error);
    });
  }

  // ------------------------------------------------------------ sessions

  async function getRunningSession() {
    const sessions = await getAll("sessions");
    return sessions.find((s) => s.end_time == null) || null;
  }

  async function stopRunningSession() {
    const running = await getRunningSession();
    if (!running) return null;
    running.end_time = nowIso();
    running.synced = false;
    await putSession(running);
    return running;
  }

  async function putSession(session) {
    const t = await tx(["sessions"], "readwrite");
    t.objectStore("sessions").put(session);
    return new Promise((resolve, reject) => {
      t.oncomplete = () => resolve(session);
      t.onerror = () => reject(t.error);
    });
  }

  // Timestamps are second-precision, so restarting the same activity
  // within the same wall-clock second (a quick Pause -> Resume, or an
  // accidental double click) collides with the (activity_id, start_time)
  // dedup index the previous session for that activity still occupies.
  // Rather than let that throw, nudge the new start a second forward and
  // retry — confirmed reachable in practice (hit this via a fast
  // stop-then-start in testing), and far better than Resume crashing.
  async function startSession(activityId) {
    await stopRunningSession();
    let start = new Date();
    for (let attempt = 0; attempt < 5; attempt++) {
      const session = { activity_id: activityId, start_time: isoFromDate(start), end_time: null, synced: false };
      const t = await tx(["sessions"], "readwrite");
      const addReq = t.objectStore("sessions").add(session);
      try {
        const id = await new Promise((resolve, reject) => {
          addReq.onsuccess = () => resolve(addReq.result);
          addReq.onerror = (e) => {
            e.preventDefault(); // it's just a collision — don't abort the transaction
            reject(new Error("dedup collision"));
          };
        });
        return { ...session, id };
      } catch (e) {
        start = new Date(start.getTime() + 1000);
      }
    }
    throw new Error("Could not start a new session (repeated timestamp collision)");
  }

  async function getSession(sessionId) {
    const t = await tx(["sessions"], "readonly");
    return (await reqToPromise(t.objectStore("sessions").get(sessionId))) || null;
  }

  // Individual (un-clipped) sessions for one activity on one calendar
  // day, for the History edit panel — mirrors db.get_sessions_for_day.
  async function getSessionsForDay(activityId, dateStr) {
    const all = await getAll("sessions");
    return all
      .filter((s) => s.activity_id === activityId && toDateStr(parseIso(s.start_time)) === dateStr)
      .sort((a, b) => (a.start_time < b.start_time ? -1 : 1));
  }

  function validateRange(startTime, endTime) {
    if (parseIso(endTime) <= parseIso(startTime)) {
      throw new Error("end_time must be after start_time");
    }
  }

  async function checkDedupCollision(activityId, startTime, excludeSessionId) {
    const all = await getAll("sessions");
    const collision = all.find(
      (s) => s.activity_id === activityId && s.start_time === startTime && s.id !== excludeSessionId
    );
    if (collision) throw new Error("A session for this activity already starts at that exact time");
  }

  async function updateSession(sessionId, { start_time, end_time }) {
    const existing = await getSession(sessionId);
    if (!existing) throw new Error("Session not found");
    const newStart = start_time ?? existing.start_time;
    const newEnd = end_time ?? existing.end_time;
    if (!newEnd) throw new Error("Can't manually edit a still-running session — stop or pause it first");
    validateRange(newStart, newEnd);
    await checkDedupCollision(existing.activity_id, newStart, sessionId);
    existing.start_time = newStart;
    existing.end_time = newEnd;
    existing.synced = false; // edited locally — needs to go out again on next sync
    return putSession(existing);
  }

  async function deleteSession(sessionId) {
    const t = await tx(["sessions"], "readwrite");
    t.objectStore("sessions").delete(sessionId);
    return new Promise((resolve, reject) => {
      t.oncomplete = () => resolve({ deleted: true });
      t.onerror = () => reject(t.error);
    });
  }

  // A user manually backdating/adding a session they forgot to track.
  async function createSessionManual({ activity_id, start_time, end_time }) {
    validateRange(start_time, end_time);
    await checkDedupCollision(activity_id, start_time, null);
    const session = { activity_id, start_time, end_time, synced: false };
    const t = await tx(["sessions"], "readwrite");
    const addReq = t.objectStore("sessions").add(session);
    return new Promise((resolve, reject) => {
      addReq.onsuccess = () => resolve({ ...session, id: addReq.result });
      addReq.onerror = () => reject(new Error("A session for this activity already starts at that exact time"));
    });
  }

  // ---------------------------------------------------------- aggregation

  async function aggregateRange(startDateStr, endDateStr) {
    const sessions = await getAll("sessions");
    const now = new Date();
    const totals = {}; // dateStr -> activityId -> seconds
    const overlapping = [];
    for (const s of sessions) {
      const st = parseIso(s.start_time);
      const en = s.end_time ? parseIso(s.end_time) : now;
      const endBound = dateStrAdd(endDateStr, 1);
      // Same overlap predicate as db.get_sessions_in_range.
      if (toDateStr(st) >= endBound) continue;
      if (en <= parseIso(startDateStr + "T00:00:00")) continue;
      overlapping.push(s);
      for (const [day, secs] of splitSessionByDay(st, en)) {
        if (day >= startDateStr && day <= endDateStr) {
          totals[day] = totals[day] || {};
          totals[day][s.activity_id] = (totals[day][s.activity_id] || 0) + secs;
        }
      }
    }
    return { totals, sessions: overlapping };
  }

  // Today's sessions in chronological order, each clipped to today's
  // boundaries — mirrors db.get_today_timeline exactly.
  async function getTodayTimeline() {
    const today = toDateStr(new Date());
    const now = new Date();
    const todayStart = parseIso(today + "T00:00:00");
    const todayEnd = new Date(todayStart.getTime() + 86400000);
    const sessions = await getAll("sessions");
    const activities = await listActivities(true);
    const byId = Object.fromEntries(activities.map((a) => [a.id, a]));

    const entries = [];
    for (const s of sessions) {
      const st = parseIso(s.start_time);
      const en = s.end_time ? parseIso(s.end_time) : now;
      for (const [day, secs] of splitSessionByDay(st, en)) {
        if (day !== today || secs <= 0) continue;
        const chunkStart = st > todayStart ? st : todayStart;
        const chunkEnd = en < todayEnd ? en : todayEnd;
        const a = byId[s.activity_id];
        entries.push({
          session_id: s.id,
          activity_id: s.activity_id,
          activity_name: a ? a.name : "?",
          color: a ? a.color : "#999999",
          category: a ? a.category : DEFAULT_CATEGORY,
          start_time: isoFromDate(chunkStart),
          end_time: isoFromDate(chunkEnd),
          seconds: secs,
          ongoing: s.end_time == null,
        });
      }
    }
    entries.sort((a, b) => (a.start_time < b.start_time ? -1 : a.start_time > b.start_time ? 1 : 0));
    return entries;
  }

  async function getToday() {
    const today = toDateStr(new Date());
    const { totals } = await aggregateRange(today, today);
    const dayTotals = totals[today] || {};
    const activities = await listActivities(false);
    const running = await getRunningSession();
    const result = activities.map((a) => ({
      id: a.id,
      name: a.name,
      color: a.color,
      category: a.category || DEFAULT_CATEGORY,
      today_seconds: dayTotals[a.id] || 0,
      running: !!(running && running.activity_id === a.id),
    }));
    return {
      date: today,
      activities: result,
      running: running ? { activity_id: running.activity_id, start_time: running.start_time } : null,
      timeline: await getTodayTimeline(),
    };
  }

  async function getHistory(start, end) {
    const today = toDateStr(new Date());
    let startDate = start || dateStrAdd(today, -6);
    let endDate = end || today;
    if (startDate > endDate) [startDate, endDate] = [endDate, startDate];

    const { totals } = await aggregateRange(startDate, endDate);
    const activities = await listActivities(true);

    const days = [];
    let cur = startDate;
    while (cur <= endDate) {
      const dayTotals = totals[cur] || {};
      days.push({ date: cur, totals: { ...dayTotals } });
      cur = dateStrAdd(cur, 1);
    }

    const usedIds = new Set();
    Object.values(totals).forEach((day) => Object.keys(day).forEach((id) => usedIds.add(id)));
    const legend = activities
      .filter((a) => usedIds.has(a.id))
      .map((a) => ({ id: a.id, name: a.name, color: a.color }));

    return { start: startDate, end: endDate, days, activities: legend };
  }

  async function getReport(start, end) {
    const today = toDateStr(new Date());
    let startDate = start || dateStrAdd(today, -6);
    let endDate = end || today;
    if (startDate > endDate) [startDate, endDate] = [endDate, startDate];

    const { totals, sessions } = await aggregateRange(startDate, endDate);
    const activities = await listActivities(true);
    const byId = Object.fromEntries(activities.map((a) => [a.id, a]));

    const perActivity = {};
    Object.values(totals).forEach((day) => {
      Object.entries(day).forEach(([aid, secs]) => {
        perActivity[aid] = (perActivity[aid] || 0) + secs;
      });
    });
    const totalSeconds = Object.values(perActivity).reduce((a, b) => a + b, 0);

    const breakdown = Object.entries(perActivity)
      .sort((a, b) => b[1] - a[1])
      .map(([aid, secs]) => {
        const a = byId[aid];
        return {
          id: aid,
          name: a ? a.name : "?",
          color: a ? a.color : "#999999",
          seconds: secs,
          pct: totalSeconds > 0 ? (secs / totalSeconds) * 100 : 0,
        };
      });

    const topActivity = breakdown[0] || null;

    const perCategory = {};
    Object.entries(perActivity).forEach(([aid, secs]) => {
      const a = byId[aid];
      const cat = a && CATEGORIES.includes(a.category) ? a.category : DEFAULT_CATEGORY;
      perCategory[cat] = (perCategory[cat] || 0) + secs;
    });
    const categoryBreakdown = Object.entries(perCategory)
      .sort((a, b) => b[1] - a[1])
      .map(([cat, secs]) => ({
        id: cat,
        label: CATEGORY_META[cat].label,
        icon: CATEGORY_META[cat].icon,
        color: CATEGORY_META[cat].color,
        seconds: secs,
        pct: totalSeconds > 0 ? (secs / totalSeconds) * 100 : 0,
      }));

    let longest = null;
    const now = new Date();
    for (const s of sessions) {
      const st = parseIso(s.start_time);
      const en = s.end_time ? parseIso(s.end_time) : now;
      const dur = (en - st) / 1000;
      if (!longest || dur > longest.seconds) {
        const a = byId[s.activity_id];
        longest = {
          activity_name: a ? a.name : "?",
          color: a ? a.color : "#999999",
          seconds: dur,
          start_time: s.start_time,
          end_time: s.end_time,
          ongoing: s.end_time == null,
        };
      }
    }

    return {
      start: startDate,
      end: endDate,
      total_seconds: totalSeconds,
      top_activity: topActivity,
      breakdown,
      category_breakdown: categoryBreakdown,
      longest_session: longest,
    };
  }

  // -------------------------------------------------------------- timer

  async function getStatus() {
    const running = await getRunningSession();
    if (!running) return { running: null };
    const activity = await getActivity(running.activity_id);
    return {
      running: {
        session_id: running.id,
        activity_id: running.activity_id,
        activity_name: activity ? activity.name : "?",
        start_time: running.start_time,
      },
    };
  }

  async function startTimer(activityId) {
    await startSession(activityId);
    return getStatus();
  }

  async function stopTimer() {
    await stopRunningSession();
    return { running: null };
  }

  // --------------------------------------------------------------- meta

  async function getMeta(key, fallback) {
    const t = await tx(["meta"], "readonly");
    const row = await reqToPromise(t.objectStore("meta").get(key));
    return row ? row.value : fallback;
  }

  async function setMeta(key, value) {
    const t = await tx(["meta"], "readwrite");
    t.objectStore("meta").put({ key, value });
    return new Promise((resolve, reject) => {
      t.oncomplete = () => resolve(value);
      t.onerror = () => reject(t.error);
    });
  }

  // --------------------------------------------------------- sync support

  async function getUnsyncedActivities() {
    return (await getAll("activities")).filter((a) => !a.synced);
  }

  async function getUnsyncedCompletedSessions() {
    return (await getAll("sessions")).filter((s) => !s.synced && s.end_time != null);
  }

  async function markActivitySynced(id) {
    const a = await getActivity(id);
    if (a) {
      a.synced = true;
      await putActivity(a);
    }
  }

  async function markSessionSynced(localId) {
    const t = await tx(["sessions"], "readwrite");
    const store = t.objectStore("sessions");
    const row = await reqToPromise(store.get(localId));
    if (row) {
      row.synced = true;
      store.put(row);
    }
    return new Promise((resolve) => {
      t.oncomplete = () => resolve();
      t.onerror = () => resolve();
    });
  }

  // Insert an activity pulled from the sync partner, but only if we don't
  // already have it (insert-missing-only — matches the server's policy).
  async function mergeActivityFromServer(activity) {
    const existing = await getActivity(activity.id);
    if (existing) return false;
    await putActivity({ ...activity, archived: !!activity.archived, category: cleanCategory(activity.category), synced: true });
    return true;
  }

  // Insert a session pulled from the sync partner, de-duped by
  // (activity_id, start_time). The server never hands back a still-
  // running session (see get_all_completed_sessions on the server side),
  // so anything arriving here always has a real end_time.
  //
  // One exception: a device that pulled a session *before* that server
  // fix existed may already have a local row for this (activity_id,
  // start_time) stuck with end_time null — a leaked "ghost" of a run
  // that has since actually finished elsewhere. That's the one case
  // where updating an existing row is safe rather than just skipping the
  // duplicate: a null end_time it already had can only be that old leak
  // (a session genuinely running on *this* device is never pushed out in
  // the first place, so it can't be what's colliding here). Filling in
  // the real end_time heals it without ever touching an already-complete
  // record.
  async function mergeSessionFromServer(session) {
    const t = await tx(["sessions"], "readwrite");
    const store = t.objectStore("sessions");
    const existing = await reqToPromise(
      store.index("dedup").get([session.activity_id, session.start_time])
    );

    if (!existing) {
      const addReq = store.add({
        activity_id: session.activity_id,
        start_time: session.start_time,
        end_time: session.end_time,
        synced: true,
      });
      return new Promise((resolve) => {
        addReq.onsuccess = () => resolve(true);
        addReq.onerror = (e) => {
          e.preventDefault(); // lost a race with something else — not fatal
          resolve(false);
        };
      });
    }

    if (existing.end_time == null && session.end_time != null) {
      existing.end_time = session.end_time;
      existing.synced = true;
      store.put(existing);
      return new Promise((resolve) => {
        t.oncomplete = () => resolve(true);
        t.onerror = () => resolve(false);
      });
    }

    return false; // already have an equivalent-or-better copy
  }

  return {
    IDLE_THRESHOLD_SECONDS,
    CATEGORIES,
    CATEGORY_META,
    nowIso,
    listActivities,
    getActivity,
    createActivity,
    updateActivity,
    deleteActivity,
    getStatus,
    startTimer,
    stopTimer,
    getToday,
    getTodayTimeline,
    getHistory,
    getReport,
    getSession,
    getSessionsForDay,
    updateSession,
    deleteSession,
    createSessionManual,
    getMeta,
    setMeta,
    getUnsyncedActivities,
    getUnsyncedCompletedSessions,
    markActivitySynced,
    markSessionSynced,
    mergeActivityFromServer,
    mergeSessionFromServer,
  };
})();
