// Manual phone <-> laptop sync. Never runs automatically — only when
// syncNow() is called (wired to the "Sync now" button in app.js).
"use strict";

const Sync = (() => {
  const TIMEOUT_MS = 6000;

  async function getSyncUrl() {
    const saved = await LocalDB.getMeta("syncUrl", null);
    return saved || location.origin;
  }

  async function setSyncUrl(url) {
    return LocalDB.setMeta("syncUrl", url.trim().replace(/\/+$/, ""));
  }

  // The phone's installed PWA is pinned to whatever origin it was
  // installed from, but the sync target can be a genuinely different
  // origin for the same server (e.g. LAN vs Tailscale) — a session
  // cookie set for one origin is never sent to the other, so relying on
  // the cookie alone silently breaks sync the moment the two addresses
  // differ. Sending the password directly sidesteps that entirely.
  async function getSyncPassword() {
    return LocalDB.getMeta("syncPassword", "");
  }

  async function setSyncPassword(password) {
    return LocalDB.setMeta("syncPassword", password);
  }

  async function getLastSyncTime() {
    return LocalDB.getMeta("lastSyncTime", null);
  }

  async function syncNow() {
    const baseUrl = await getSyncUrl();
    const password = await getSyncPassword();
    const syncEndpoint = baseUrl + "/api/sync";
    const unsyncedActivities = await LocalDB.getUnsyncedActivities();
    const unsyncedSessions = await LocalDB.getUnsyncedCompletedSessions();

    const body = {
      password,
      activities: unsyncedActivities.map((a) => ({
        id: a.id,
        name: a.name,
        color: a.color,
        category: a.category,
        archived: a.archived,
        created_at: a.created_at,
      })),
      sessions: unsyncedSessions.map((s) => ({
        activity_id: s.activity_id,
        start_time: s.start_time,
        end_time: s.end_time,
      })),
    };

    // Requested diagnostics: exactly what's being hit and what came back,
    // visible in devtools (chrome://inspect from a laptop, for the phone)
    // regardless of how the attempt turns out.
    console.log(`[sync] target: ${syncEndpoint}`);
    console.log(`[sync] pushing ${unsyncedActivities.length} activities, ${unsyncedSessions.length} sessions`);

    let res;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
      res = await fetch(syncEndpoint, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      clearTimeout(timeout);
      console.log(`[sync] response: HTTP ${res.status}`);
    } catch (e) {
      console.log(`[sync] fetch threw: ${e.name}: ${e.message}`);
      const reason = e.name === "AbortError" ? "timed out" : e.message || "network error";
      return {
        ok: false,
        reason: "unreachable",
        message: `Couldn't reach the laptop at ${syncEndpoint} (${reason}). Check the address (⚙) and that the laptop is reachable.`,
      };
    }

    if (res.status === 401) {
      console.log("[sync] 401 — cookie invalid for this origin AND stored sync password didn't match");
      return {
        ok: false,
        reason: "auth",
        message: "Reached the laptop, but the sync password is wrong or unset. Set it via ⚙ next to Sync now.",
      };
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      console.log(`[sync] non-OK response body: ${text}`);
      return { ok: false, reason: "error", message: `Sync failed (server said: ${res.status}).` };
    }

    const result = await res.json();
    console.log(`[sync] server reported inserted_activities=${result.inserted_activities}, inserted_sessions=${result.inserted_sessions}, returned ${(result.activities || []).length} activities / ${(result.sessions || []).length} sessions total`);

    // Mark what we just pushed as synced so the next push doesn't resend it.
    await Promise.all(unsyncedActivities.map((a) => LocalDB.markActivitySynced(a.id)));
    await Promise.all(unsyncedSessions.map((s) => LocalDB.markSessionSynced(s.id)));

    // Pull in anything the laptop has that we don't.
    let pulledActivities = 0;
    for (const a of result.activities || []) {
      if (await LocalDB.mergeActivityFromServer(a)) pulledActivities++;
    }
    let pulledSessions = 0;
    for (const s of result.sessions || []) {
      if (await LocalDB.mergeSessionFromServer(s)) pulledSessions++;
    }

    await LocalDB.setMeta("lastSyncTime", LocalDB.nowIso());

    const sent = unsyncedActivities.length + unsyncedSessions.length;
    const received = pulledActivities + pulledSessions;

    let message;
    if (sent === 0 && received === 0) {
      message = "Nothing to sync — already up to date.";
    } else {
      const parts = [];
      if (sent > 0) parts.push(`sent ${sent} new item${sent === 1 ? "" : "s"}`);
      if (received > 0) parts.push(`received ${received} new item${received === 1 ? "" : "s"}`);
      message = "Synced — " + parts.join(", ") + ".";
    }

    return { ok: true, sent, received, message };
  }

  return { getSyncUrl, setSyncUrl, getSyncPassword, setSyncPassword, getLastSyncTime, syncNow };
})();
