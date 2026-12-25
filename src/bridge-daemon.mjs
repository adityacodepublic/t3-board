import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { inspector } from "@vercel/board/inspect";
import { LocalBoardOps } from "./board-ops.mjs";
import {
  BOARD_DIR,
  BOARD_URL,
  BRIDGE_HOST,
  BRIDGE_PORT,
  BRIDGE_URL,
  STATE_DIR,
  ensureStateDir,
  readJsonFile,
  writeJsonFile,
} from "./config.mjs";
import { authorOf } from "./summarizers.mjs";
import { LocalT3Client } from "./t3-client.mjs";

// Silence Node's experimental SQLite warning (matches vb serve).
const origEmitWarning = process.emitWarning;
process.emitWarning = (warning, ...rest) => {
  const msg = typeof warning === "string" ? warning : warning?.message || "";
  if (/SQLite is an experimental feature/.test(msg)) return;
  return origEmitWarning.call(process, warning, ...rest);
};

const IDENTITIES_FILE = "identities.json";
const WAKES_FILE = "wake-log.json";
const PID_FILE = path.join(STATE_DIR, "bridge.pid");
const LOG_FILE = path.join(STATE_DIR, "bridge.log");
const MAX_WAKE_LOG = 100;
const DEFAULT_COALESCE_MS = 3000;

function appendLog(line) {
  try {
    ensureStateDir();
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${line}\n`, "utf8");
  } catch {}
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function forwardWebHandler(handler, origin, req, res) {
  const controller = new AbortController();
  res.on("close", () => controller.abort());
  try {
    let body;
    if (req.method !== "GET" && req.method !== "HEAD") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      if (chunks.length > 0) body = new Uint8Array(Buffer.concat(chunks));
    }
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string") headers.set(k, v);
      else if (Array.isArray(v)) for (const item of v) headers.append(k, item);
    }
    const webReq = new Request(`${origin}${req.url || "/"}`, {
      method: req.method || "GET",
      headers,
      ...(body ? { body } : {}),
      signal: controller.signal,
    });
    const webRes = await handler(webReq);
    const outHeaders = {};
    webRes.headers.forEach((value, key) => {
      outHeaders[key] = value;
    });
    res.writeHead(webRes.status, outHeaders);
    if (webRes.body) {
      try {
        for await (const chunk of webRes.body) res.write(chunk);
      } catch {}
    }
    res.end();
  } catch (err) {
    if (!res.headersSent) {
      sendJson(res, 500, { ok: false, error: err?.message || String(err) });
    } else {
      res.end();
    }
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function actorMatchesProfile(actor, profile, localPrincipal) {
  if (!actor || !profile) return false;
  const p = String(profile).trim().toLowerCase();
  const id = String(actor.id || actor.actor || "").toLowerCase();
  const handle = String(actor.handle || "").toLowerCase();
  const profileField = String(actor.profile || "").toLowerCase();
  if (profileField && profileField === p) return true;
  if (localPrincipal && id === `${localPrincipal.toLowerCase()}+${p}`) return true;
  if (id.endsWith(`+${p}`) || id.endsWith(`:${p}`)) return true;
  if (handle === p || handle.endsWith(`/${p}`)) return true;
  return false;
}

function slugifyProfile(raw, threadId) {
  const hash = crypto.createHash("sha256").update(threadId).digest("hex").slice(0, 4);
  const cleaned = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 26)
    .replace(/-+$/, "");
  const base = cleaned && /^[a-z]/.test(cleaned) ? cleaned : `agent-${cleaned || "t3"}`;
  return `${base}-${hash}`;
}

export class BoardT3BridgeDaemon {
  constructor() {
    this.board = new LocalBoardOps();
    this.t3 = new LocalT3Client();
    // Permanent threadId -> identity & wake record
    // { threadId, profile, muted, watchedTaskIds: [], claimedTaskIds: [], coalesceMs, createdAt }
    this.identities = new Map();
    this.profileToThread = new Map();
    this.inboxWatchers = new Map(); // profileLower -> { abort, status, lastCursor }
    this.globalWatchAbort = null;
    this.globalWatchStatus = "starting";
    this.pendingWakes = new Map(); // t3ThreadId -> { timer, items: [] }
    this.recentUrgentByThread = new Map(); // `${t3ThreadId}::${boardThreadId}` -> timestampMs
    this.seenEvents = new Set();
    this.wakeLog = readJsonFile(WAKES_FILE, []);
    this.leaseTimer = null;
    this.server = null;

    const saved = readJsonFile(IDENTITIES_FILE, []);
    for (const rec of Array.isArray(saved) ? saved : []) {
      if (rec?.threadId && rec?.profile) {
        this.identities.set(rec.threadId, rec);
        this.profileToThread.set(rec.profile.toLowerCase(), rec.threadId);
      }
    }
  }

  _persistIdentities() {
    writeJsonFile(IDENTITIES_FILE, Array.from(this.identities.values()));
  }

  _recordWake(entry) {
    this.wakeLog.unshift({ at: new Date().toISOString(), ...entry });
    if (this.wakeLog.length > MAX_WAKE_LOG) this.wakeLog.length = MAX_WAKE_LOG;
    writeJsonFile(WAKES_FILE, this.wakeLog);
  }

  _markSeen(key) {
    if (this.seenEvents.has(key)) return false;
    this.seenEvents.add(key);
    if (this.seenEvents.size > 4000) {
      const iter = this.seenEvents.values();
      for (let i = 0; i < 1000; i++) this.seenEvents.delete(iter.next().value);
    }
    return true;
  }

  /**
   * Resolves caller identity:
   * - If `T3CODE_THREAD_ID` is injected by T3 Code (Antigravity/Codex/Claude, and OpenCode with CommandRelay):
   *   locks permanently to that `threadId` (non-spoofable; any `as` arg is ignored) and auto-binds wakeups.
   * - Fallback (e.g. OpenCode on T3 <= v0.1.17 without CommandRelay):
   *   uses `args.as` profile, and checks profile-reservation `token` if that profile was locked via `bind`.
   */
  async resolveCaller(callerThreadId, args = {}) {
    const cleanId = String(callerThreadId || "").trim();
    if (cleanId) {
      const rec = await this.ensureIdentityForThread(cleanId);
      return {
        mode: "locked-thread",
        threadId: rec.threadId,
        profile: rec.profile,
        identity: rec,
      };
    }

    // Fallback path when provider (e.g. OpenCode v0.1.17) does not inject T3CODE_THREAD_ID.
    const requestedProfile = String(args.as || "").trim();
    if (!requestedProfile) {
      throw new Error(
        "This provider did not inject T3CODE_THREAD_ID (e.g. OpenCode without CommandRelay). Pass `as: \"<your-profile-name>\"` on calls (and optionally bind wakeups once with `board_inbox(action: 'bind', threadId: '...', as: '...')`).",
      );
    }
    const lower = requestedProfile.toLowerCase();
    const mappedThreadId = this.profileToThread.get(lower);
    const rec = mappedThreadId ? this.identities.get(mappedThreadId) : null;

    // Anti-impersonation guard:
    // - If profile is locked to a T3CODE_THREAD_ID (no authToken), fallback callers can never use it.
    // - If profile was reserved via fallback `bind` (has authToken), require matching `token`.
    if (rec) {
      if (!rec.authToken) {
        throw new Error(
          `Impersonation blocked: profile "${rec.profile}" is permanently locked to another T3 thread. Choose a different profile name with \`as\`.`,
        );
      }
      if (args.token !== rec.authToken) {
        throw new Error(
          `Impersonation blocked: profile "${rec.profile}" is reserved. Pass its \`token\`, recover it with \`board_inbox({ action: 'bind', threadId, as: '${rec.profile}' })\` if you own that thread, or use a different profile name.`,
        );
      }
    }
    return {
      mode: "fallback-profile",
      threadId: rec?.threadId ?? null,
      profile: rec?.profile ?? requestedProfile,
      identity: rec ?? null,
    };
  }

  async ensureIdentityForThread(t3ThreadId, preferredProfile = null, issueToken = false) {
    const cleanId = String(t3ThreadId || "").trim();
    const existing = this.identities.get(cleanId);
    if (existing) {
      if (issueToken && !existing.authToken) {
        existing.authToken = crypto.randomBytes(12).toString("hex");
        this._persistIdentities();
      }
      return existing;
    }

    let profile;
    if (preferredProfile) {
      const cleanPref = String(preferredProfile)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-");
      const takenBy = this.profileToThread.get(cleanPref);
      if (takenBy && takenBy !== cleanId) {
        throw new Error(`Profile "${cleanPref}" is already reserved by another T3 thread.`);
      }
      profile = cleanPref;
    } else {
      let title = null;
      try {
        const threadInfo = await this.t3.callMcpTool("t3_thread_read", {
          threadId: cleanId,
          limit: 1,
        });
        title = threadInfo?.thread?.title || null;
      } catch {}
      profile = slugifyProfile(title, cleanId);
      if (this.profileToThread.has(profile.toLowerCase())) {
        profile = `${profile}-${crypto.randomBytes(2).toString("hex")}`;
      }
    }

    const record = {
      threadId: cleanId,
      profile,
      authToken: issueToken ? crypto.randomBytes(12).toString("hex") : null,
      muted: false,
      watchedTaskIds: [],
      leafModeTaskIds: [],
      intermediateTaskIds: [],
      claimedTaskIds: [],
      coalesceMs: DEFAULT_COALESCE_MS,
      createdAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
    };
    this.identities.set(cleanId, record);
    this.profileToThread.set(profile.toLowerCase(), cleanId);
    this._persistIdentities();
    this._reconcileInboxWatchers();
    console.error(`[bridge] Assigned permanent identity ${this.board.mentionForProfile(profile)} -> ${cleanId}`);
    return record;
  }

  _recordUrgentSuppression(t3ThreadId, boardThreadId) {
    if (!t3ThreadId || !boardThreadId) return;
    const now = Date.now();
    this.recentUrgentByThread.set(`${t3ThreadId}::${boardThreadId}`, now);
    // Drop any already-queued non-urgent pings for this same board thread.
    const bucket = this.pendingWakes.get(t3ThreadId);
    if (bucket) {
      bucket.items = bucket.items.filter((i) => String(i.threadId || "") !== String(boardThreadId));
      if (bucket.items.length === 0) {
        if (bucket.timer) clearTimeout(bucket.timer);
        this.pendingWakes.delete(t3ThreadId);
      }
    }
    if (this.recentUrgentByThread.size > 500) {
      for (const [k, ts] of this.recentUrgentByThread.entries()) {
        if (now - ts > 60_000) this.recentUrgentByThread.delete(k);
      }
    }
  }

  _queueWake(t3ThreadId, item, coalesceMs = DEFAULT_COALESCE_MS) {
    if (!t3ThreadId) return;
    const identity = this.identities.get(t3ThreadId);
    if (identity?.muted) return;

    if (item.dedupeKey && !this._markSeen(`${t3ThreadId}::${item.dedupeKey}`)) {
      return;
    }
    if (item.priority === "urgent") {
      this._recordUrgentSuppression(t3ThreadId, item.threadId);
      this._sendImmediateUrgent(t3ThreadId, item).catch((err) => {
        console.error(`[bridge] urgent wake failed for ${t3ThreadId}:`, err?.message || err);
      });
      return;
    }
    // Suppress redundant follow-up non-urgent ping for the same board thread right after an urgent wake.
    if (item.threadId) {
      const lastUrgent = this.recentUrgentByThread.get(`${t3ThreadId}::${item.threadId}`);
      if (lastUrgent && Date.now() - lastUrgent < 6000) {
        return;
      }
    }
    let bucket = this.pendingWakes.get(t3ThreadId);
    if (!bucket) {
      bucket = { items: [], timer: null };
      this.pendingWakes.set(t3ThreadId, bucket);
    }
    bucket.items.push(item);
    if (bucket.timer) clearTimeout(bucket.timer);
    bucket.timer = setTimeout(() => {
      this._flushPing(t3ThreadId).catch((err) => {
        console.error(`[bridge] flushPing failed for ${t3ThreadId}:`, err?.message || err);
      });
    }, Math.max(200, Math.min(coalesceMs, 10_000)));
  }

  async _sendImmediateUrgent(t3ThreadId, item) {
    const t3Mode = item.urgentDelivery === "immediate" ? "restart" : "auto";
    const label = t3Mode === "restart" ? "Board (urgent/immediate)" : "Board (urgent)";
    // Clean, minimal UI message — zero boilerplate syntax!
    const message = `${label}: #${item.threadId || "?"} from ${item.from || "board"} — ${item.urgentText}`;
    const clientRequestId = `board-urgent:${crypto.randomUUID()}`;
    try {
      const res = await this.t3.sendToThread({
        threadId: t3ThreadId,
        message,
        mode: t3Mode,
        clientRequestId,
      });
      this._recordWake({
        t3ThreadId,
        priority: "urgent",
        urgentDelivery: item.urgentDelivery || "auto",
        mode: t3Mode,
        count: 1,
        kinds: [item.kind],
        via: res.via,
        ok: true,
        preview: message.slice(0, 200),
      });
      console.error(`[bridge] ${label} (${t3Mode}) -> ${t3ThreadId} via ${res.via}`);
    } catch (err) {
      this._recordWake({
        t3ThreadId,
        priority: "urgent",
        urgentDelivery: item.urgentDelivery || "auto",
        mode: t3Mode,
        count: 1,
        kinds: [item.kind],
        ok: false,
        error: err?.message || String(err),
        preview: message.slice(0, 200),
      });
      console.error(`[bridge] Failed urgent wake for ${t3ThreadId}:`, err?.message || err);
    }
  }

  async _flushPing(t3ThreadId) {
    const bucket = this.pendingWakes.get(t3ThreadId);
    if (!bucket || bucket.items.length === 0) return;
    this.pendingWakes.delete(t3ThreadId);
    const items = bucket.items;

    // Group updates cleanly by board thread so the 1-line wake says WHAT happened (no opaque "+1").
    const byThread = new Map();
    for (const i of items) {
      const key = String(i.threadId || i.kind || "?");
      const existing = byThread.get(key);
      if (!existing || String(i.kind || "").startsWith("task.")) {
        byThread.set(key, i);
      }
    }
    const parts = Array.from(byThread.values())
      .slice(0, 5)
      .map((i) => {
        const tid = i.threadId ? `#${i.threadId}` : "";
        const kind = String(i.kind || "");
        if (kind.startsWith("task.")) {
          const st = kind.slice(5);
          return `${tid} ${st}`.trim();
        }
        if (i.summary) return `${tid} ${i.summary}`.trim();
        const who = i.from ? `from ${i.from}` : kind;
        return `${tid} ${who}`.trim();
      });
    const more = byThread.size > 5 ? ` (+${byThread.size - 5} more)` : "";
    // Clean 1-line notification with zero tool boilerplate in chat UI!
    const message = `Board: ${parts.join(", ")}${more}`;
    const clientRequestId = `board-ping:${crypto.randomUUID()}`;

    try {
      const res = await this.t3.sendToThread({
        threadId: t3ThreadId,
        message,
        mode: "auto",
        clientRequestId,
      });
      this._recordWake({
        t3ThreadId,
        priority: "ping",
        mode: "auto",
        count: items.length,
        kinds: items.map((i) => i.kind),
        via: res.via,
        ok: true,
        preview: message.slice(0, 200),
      });
      console.error(`[bridge] Ping (auto) -> ${t3ThreadId} via ${res.via} (${items.length})`);
    } catch (err) {
      this._recordWake({
        t3ThreadId,
        priority: "ping",
        mode: "auto",
        count: items.length,
        kinds: items.map((i) => i.kind),
        ok: false,
        error: err?.message || String(err),
        preview: message.slice(0, 200),
      });
      console.error(`[bridge] Failed ping for ${t3ThreadId}:`, err?.message || err);
    }
  }

  _reconcileInboxWatchers() {
    const needed = new Set();
    for (const rec of this.identities.values()) {
      if (!rec.muted && rec.profile) needed.add(rec.profile.toLowerCase());
    }
    for (const [profile, watcher] of this.inboxWatchers.entries()) {
      if (!needed.has(profile)) {
        watcher.abort.abort();
        this.inboxWatchers.delete(profile);
      }
    }
    for (const profile of needed) {
      if (!this.inboxWatchers.has(profile)) {
        this._startInboxWatcher(profile);
      }
    }
  }

  _startInboxWatcher(profileLower) {
    const abort = new AbortController();
    const state = { abort, status: "connecting", lastCursor: null };
    this.inboxWatchers.set(profileLower, state);

    (async () => {
      const client = this.board.forProfile(profileLower);
      try {
        const initial = await client.inbox.poll({}, abort.signal);
        state.lastCursor = initial.cursor;
      } catch (err) {
        if (abort.signal.aborted) return;
        console.error(`[bridge] inbox init poll failed for ${profileLower}:`, err?.message || err);
      }

      while (!abort.signal.aborted) {
        try {
          for await (const ev of client.inbox.events(
            state.lastCursor ? { after: state.lastCursor } : {},
            {
              signal: abort.signal,
              onState: (s) => {
                state.status = s;
              },
            },
          )) {
            if (abort.signal.aborted) break;
            if (ev.cursor) state.lastCursor = ev.cursor;
            if (ev.type !== "inbox.item") continue;
            if (ev.change !== "arrived" && ev.change !== "task" && ev.change !== "unsnoozed") {
              continue;
            }
            const item = ev.item;
            const latest = item?.last || item?.first;
            if (actorMatchesProfile(latest?.by, profileLower, this.board.localPrincipal)) {
              continue;
            }

            const targetThreadId = this.profileToThread.get(profileLower);
            if (!targetThreadId) continue;
            const rec = this.identities.get(targetThreadId);
            if (!rec || rec.muted) continue;

            const latestLabels = latest?.labels || {};
            const rootLabels = item.first?.labels || {};
            const isImmediate =
              latestLabels.priority === "immediate" ||
              latestLabels.urgent_delivery === "immediate";
            const isUrgent =
              isImmediate ||
              latestLabels.priority === "urgent" ||
              rootLabels.priority === "urgent" ||
              (ev.change === "task" &&
                (item.first?.task?.state === "blocked" || item.first?.task?.state === "failed"));

            const fromWho = authorOf(latest);
            const isIntermediate =
              Array.isArray(rec.intermediateTaskIds) && rec.intermediateTaskIds.includes(item.thread);
            const reasons = Array.isArray(item.reasons) ? item.reasons : [];
            const explicitlyMentioned = reasons.includes("mention");
            // For intermediate DAG tasks in leaf-wake mode, skip routine non-urgent replies/completions
            // unless explicitly @mentioned or blocked/failed.
            if (isIntermediate && !isUrgent && !explicitlyMentioned) {
              continue;
            }
            const cleanText = String(latest?.text || "")
              .replace(/@\[[^\]]+\]\s*/g, "")
              .trim()
              .slice(0, 220);
            const summaryLabel =
              ev.change === "task" && item.first?.task?.state
                ? item.first.task.state
                : explicitlyMentioned
                  ? `mention from ${fromWho}`
                  : `reply from ${fromWho}`;

            this._queueWake(
              targetThreadId,
              {
                priority: isUrgent ? "urgent" : "ping",
                urgentDelivery: isImmediate ? "immediate" : "auto",
                kind: `inbox.${ev.change}`,
                threadId: item.thread,
                from: fromWho,
                summary: summaryLabel,
                dedupeKey: `msg:${latest?.id || item.thread}:v${latest?.version ?? 0}:${ev.change}`,
                urgentText: cleanText || `Task ${item.first?.task?.state || "update"}`,
              },
              rec.coalesceMs ?? DEFAULT_COALESCE_MS,
            );
          }
        } catch (err) {
          if (abort.signal.aborted) break;
          state.status = "retrying";
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
    })();
  }

  _startGlobalBoardWatcher() {
    const abort = new AbortController();
    this.globalWatchAbort = abort;

    (async () => {
      let lastCursor = null;
      try {
        const init = await this.board.rootBoard.poll({ all: false }, abort.signal);
        lastCursor = init.cursor;
      } catch (err) {
        if (!abort.signal.aborted) {
          console.error("[bridge] global poll init failed:", err?.message || err);
        }
      }

      while (!abort.signal.aborted) {
        try {
          for await (const ev of this.board.rootBoard.events(
            lastCursor ? { after: lastCursor } : {},
            {
              signal: abort.signal,
              onState: (s) => {
                this.globalWatchStatus = s;
              },
            },
          )) {
            if (abort.signal.aborted) break;
            if (ev.cursor) lastCursor = ev.cursor;
            await this._handleGlobalBoardEvent(ev);
          }
        } catch (err) {
          if (abort.signal.aborted) break;
          this.globalWatchStatus = "retrying";
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
    })();
  }

  async _handleGlobalBoardEvent(ev) {
    const msg = ev.message;
    if (!msg) return;
    const evType = String(ev.type || "");
    if (!evType.startsWith("task.")) return;

    const rootId = msg.re || msg.id;
    const taskState = msg.task?.state;
    // Wake task creators only on terminal/attention states (not `ready`, which is for workers).
    const wakeStates = new Set(["completed", "failed", "blocked", "canceled"]);
    if (taskState && !wakeStates.has(taskState)) return;

    const actor = ev.actor || msg.by;
    const fromWho = authorOf({ ...msg, ...(ev.actor ? { author: ev.actor } : {}) });

    // Wake task creator/watcher when a task they created finishes, blocks, or fails!
    for (const rec of this.identities.values()) {
      if (rec.muted) continue;
      if (!Array.isArray(rec.watchedTaskIds) || !rec.watchedTaskIds.includes(rootId)) continue;
      if (actorMatchesProfile(actor, rec.profile, this.board.localPrincipal)) continue;

      const isUrgent = taskState === "blocked" || taskState === "failed";
      // In default `wakeOn: "leaf"` batch mode, skip routine completions of intermediate DAG prerequisites
      // (still always wakes immediately if any intermediate task blocks, fails, or cancels!).
      if (
        taskState === "completed" &&
        Array.isArray(rec.intermediateTaskIds) &&
        rec.intermediateTaskIds.includes(rootId)
      ) {
        continue;
      }
      const detail = msg.task?.reason || msg.task?.result || taskState || evType;
      this._queueWake(
        rec.threadId,
        {
          priority: isUrgent ? "urgent" : "ping",
          urgentDelivery: "auto",
          kind: `task.${taskState || evType}`,
          threadId: rootId,
          from: fromWho,
          dedupeKey: `task:${rootId}:${taskState || evType}:${ev.cursor}`,
          urgentText: `Task #${rootId} ${taskState}: ${detail}`,
        },
        rec.coalesceMs ?? DEFAULT_COALESCE_MS,
      );
    }
  }

  _startLeaseAndT3EventSync() {
    this.leaseTimer = setInterval(async () => {
      const now = Date.now();
      for (const rec of this.identities.values()) {
        if (!Array.isArray(rec.claimedTaskIds) || rec.claimedTaskIds.length === 0) continue;
        for (const taskId of [...rec.claimedTaskIds]) {
          const claim = this.board._getClaim(taskId, rec.profile);
          if (!claim) {
            rec.claimedTaskIds = rec.claimedTaskIds.filter((id) => id !== taskId);
            this._persistIdentities();
            continue;
          }
          const untilMs = Date.parse(claim.until);
          if (Number.isFinite(untilMs) && untilMs - now < 120_000) {
            try {
              await this.board.settle({ action: "renew", id: taskId, profile: rec.profile });
              console.error(`[bridge] Auto-renewed lease for #${taskId} (${rec.profile})`);
            } catch (err) {
              console.error(`[bridge] Lease renewal failed for #${taskId}:`, err?.message || err);
            }
          }
        }
      }
    }, 30_000);

    this.t3.onMilestone(async (event) => {
      if (!event?.threadId) return;
      const rec = this.identities.get(event.threadId);
      if (!rec || !Array.isArray(rec.claimedTaskIds) || rec.claimedTaskIds.length === 0) return;

      if (event.type === "thread.needs_input") {
        for (const taskId of rec.claimedTaskIds) {
          try {
            await this.board.post({
              messageId: taskId,
              profile: rec.profile,
              text: "Waiting for human input/approval in T3 Code.",
            });
          } catch {}
        }
      } else if (event.type === "thread.run_settled") {
        const status = event.status || event.outcome;
        if (status === "failed" || status === "cancelled" || status === "interrupted") {
          for (const taskId of [...rec.claimedTaskIds]) {
            if (!this.board._getClaim(taskId, rec.profile)) continue;
            try {
              await this.board.settle({
                action: "fail",
                id: taskId,
                profile: rec.profile,
                reason: `Linked T3 Code run ended (${status})`,
              });
              rec.claimedTaskIds = rec.claimedTaskIds.filter((id) => id !== taskId);
              this._persistIdentities();
            } catch {}
          }
        }
      }
    });

    this.t3.startEventStream();
    this._startIdentityPruning();
  }

  _startIdentityPruning() {
    // Prune archived/settled/deleted T3 threads and idle watchers so SSE streams never grow unbounded.
    const runSweep = () => {
      this.pruneStaleIdentities().catch((err) => {
        console.error("[bridge] identity prune failed:", err?.message || err);
      });
    };
    setTimeout(runSweep, 30_000);
    this.pruneTimer = setInterval(runSweep, 5 * 60_000);
  }

  async pruneStaleIdentities() {
    const now = Date.now();
    const IDLE_MUTE_MS = 24 * 60 * 60 * 1000; // 24h idle -> pause SSE watcher
    const IDLE_DELETE_MS = 7 * 24 * 60 * 60 * 1000; // 7d idle -> remove record
    const pruned = [];
    const muted = [];
    let changed = false;

    for (const [tid, rec] of Array.from(this.identities.entries())) {
      const hasClaims = Array.isArray(rec.claimedTaskIds) && rec.claimedTaskIds.length > 0;
      if (hasClaims) continue;

      let shouldDelete = false;
      // Check live T3 thread status when OAuth MCP client is available.
      // Note: Do NOT prune on `t.settled === true` — T3 auto-settles subagent threads right after each turn
      // even while they are actively listening on the Board! Only prune deleted or archived threads immediately.
      if (this.t3.getStatus().oauthConnected) {
        try {
          const info = await this.t3.callMcpTool("t3_thread_read", { threadId: tid, limit: 1 });
          const t = info?.thread;
          if (!t || t.archived === true) {
            shouldDelete = true;
          }
        } catch (err) {
          const msg = String(err?.message || "");
          if (/thread_not_found|not found|no longer available|unknown thread|404/i.test(msg)) {
            shouldDelete = true;
          }
        }
      }

      const lastMs = Date.parse(rec.lastSeenAt || rec.createdAt || 0) || 0;
      const idleMs = now - lastMs;
      if (!shouldDelete && idleMs > IDLE_DELETE_MS) {
        shouldDelete = true;
      }

      if (shouldDelete) {
        this.identities.delete(tid);
        if (rec.profile && this.profileToThread.get(rec.profile.toLowerCase()) === tid) {
          this.profileToThread.delete(rec.profile.toLowerCase());
        }
        pruned.push({ threadId: tid, profile: rec.profile });
        changed = true;
      } else if (!rec.muted && idleMs > IDLE_MUTE_MS) {
        rec.muted = true;
        muted.push({ threadId: tid, profile: rec.profile });
        changed = true;
      }
    }

    if (changed) {
      this._persistIdentities();
      this._reconcileInboxWatchers();
      console.error(`[bridge] Pruned ${pruned.length} stale identities, muted ${muted.length} idle watchers.`);
    }
    return { pruned, muted, remaining: this.identities.size };
  }

  async _syncLeafWatchers() {
    const leafOwners = Array.from(this.identities.values()).filter(
      (rec) => Array.isArray(rec.leafModeTaskIds) && rec.leafModeTaskIds.length > 0,
    );
    if (leafOwners.length === 0) return;

    let openTasks = [];
    try {
      const page = await this.board.rootBoard.tasks.list({ state: "all", limit: 100 });
      openTasks = (page.tasks || [])
        .map((t) => t.message || t)
        .filter((m) => {
          const st = m?.task?.state;
          return st && !["completed", "canceled"].includes(st);
        });
    } catch {
      return;
    }

    const activePrereqs = new Set();
    for (const m of openTasks) {
      const deps = Array.isArray(m?.task?.needs) ? m.task.needs : [];
      for (const depId of deps) activePrereqs.add(depId);
    }

    let changed = false;
    for (const rec of leafOwners) {
      const nextIntermediate = rec.leafModeTaskIds.filter((id) => activePrereqs.has(id));
      const prev = Array.isArray(rec.intermediateTaskIds) ? rec.intermediateTaskIds : [];
      if (
        nextIntermediate.length !== prev.length ||
        nextIntermediate.some((id, idx) => id !== prev[idx])
      ) {
        rec.intermediateTaskIds = nextIntermediate;
        changed = true;
      }
    }
    if (changed) this._persistIdentities();
  }

  _withAuthWarning(result) {
    const warning = this.t3.getStatus().authWarning;
    if (!warning || !result || typeof result !== "object") return result;
    return { ...result, authWarning: warning };
  }

  getBridgeStatus() {
    return {
      boardUrl: BOARD_URL,
      boardInspectorUrl: BOARD_URL.replace(/\/api\/board$/, ""),
      localHandle: this.board.localHandle,
      globalBoardStream: this.globalWatchStatus,
      inboxWatchers: Object.fromEntries(
        Array.from(this.inboxWatchers.entries()).map(([k, v]) => [
          k,
          { status: v.status, lastCursor: v.lastCursor },
        ]),
      ),
      t3: this.t3.getStatus(),
      identities: Array.from(this.identities.values()).map(({ authToken, ...rest }) => ({
        ...rest,
        hasAuthToken: Boolean(authToken),
      })),
      heldClaims: this.board.getAllHeldClaims().map((c) => ({
        taskId: c.taskId,
        profile: c.profile,
        until: c.until,
      })),
      recentWakes: this.wakeLog.slice(0, 20),
    };
  }

  async executeTool(name, args = {}, callerThreadId) {
    // Allow explicit `board_inbox(action: "bind", threadId, as)` in fallback providers (e.g. OpenCode v0.1.17)
    // to reserve a profile, get an anti-impersonation token, and enable automatic live wakeups.
    if (name === "board_inbox" && args.action === "bind") {
      const tid = String(callerThreadId || args.threadId || "").trim();
      if (!tid) {
        throw new Error("board_inbox(action: 'bind') requires `threadId` when T3CODE_THREAD_ID is not injected.");
      }
      const existing = this.identities.get(tid);
      if (existing && !callerThreadId) {
        const cleanPref = String(args.as || "")
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, "-");
        const sameProfile = Boolean(cleanPref) && cleanPref === existing.profile.toLowerCase();
        const validToken = Boolean(existing.authToken) && args.token === existing.authToken;
        // Idempotent recovery: allow same threadId + same profile (or valid token) on fallback-reserved profiles
        // so context compaction never locks an agent out; still block locked-thread profiles or mismatched profiles.
        if (!existing.authToken || (!validToken && !sameProfile)) {
          throw new Error(
            `Impersonation blocked: T3 thread "${tid}" is already bound to "${existing.profile}".`,
          );
        }
      }
      const rec = await this.ensureIdentityForThread(tid, args.as || null, !callerThreadId);
      rec.lastSeenAt = new Date().toISOString();
      this._persistIdentities();
      return this._withAuthWarning({
        ok: true,
        identityMode: callerThreadId ? "locked-thread" : "fallback-profile-reserved",
        profile: rec.profile,
        mention: this.board.mentionForProfile(rec.profile),
        threadId: rec.threadId,
        ...(rec.authToken && !callerThreadId ? { token: rec.authToken } : {}),
        t3DeliveryMode: this.t3.getStatus().mode,
      });
    }

    const caller = await this.resolveCaller(callerThreadId, args);
    const { profile, identity, mode: identityMode } = caller;
    if (identity) {
      identity.lastSeenAt = new Date().toISOString();
    }

    switch (name) {
      case "board_read": {
        const res = await this.board.read({ ...args, profile });
        if (res?.me) res.me.identityMode = identityMode;
        return this._withAuthWarning(res);
      }

      case "board_post":
        return await this.board.post({ ...args, profile });

      case "board_inbox": {
        if (args.action === "mute") {
          if (!identity) throw new Error("Not bound to a T3 thread yet.");
          identity.muted = true;
          this._persistIdentities();
          this._reconcileInboxWatchers();
          return { ok: true, muted: true, profile };
        }
        if (args.action === "unmute") {
          if (!identity) throw new Error("Not bound to a T3 thread yet.");
          identity.muted = false;
          this._persistIdentities();
          this._reconcileInboxWatchers();
          return { ok: true, muted: false, profile };
        }
        return this._withAuthWarning(await this.board.inbox({ ...args, profile }));
      }

      case "board_ping": {
        const toProfile = String(args.to || "").trim();
        if (!toProfile) throw new Error("board_ping requires `to` (target agent profile or @handle)");
        const urgent = Boolean(args.urgent);
        const delivery = args.delivery === "immediate" ? "immediate" : "auto";
        const handle = this.board.mentionForProfile(toProfile);
        const bodyText = `${handle} ${String(args.message || "Please check your board inbox.").trim()}`;
        const labels = urgent
          ? {
              priority: delivery === "immediate" ? "immediate" : "urgent",
              ...(delivery === "immediate" ? { urgent_delivery: "immediate" } : {}),
            }
          : undefined;
        const posted = await this.board.post({
          ...(args.messageId ? { messageId: args.messageId } : { channel: args.channel || "pings" }),
          text: bodyText,
          labels,
          profile,
        });
        return this._withAuthWarning(posted);
      }

      case "board_tasks": {
        const res = await this.board.tasks({ ...args, profile });
        if (args.action === "create" && identity) {
          const createdTasks = Array.isArray(res?.tasks)
            ? res.tasks
            : res?.task
              ? [res.task]
              : res?.id
                ? [res]
                : [];
          const createdIds = createdTasks.map((t) => t.id).filter(Boolean);
          if (createdIds.length > 0) {
            identity.watchedTaskIds = Array.from(
              new Set([...(identity.watchedTaskIds || []), ...createdIds]),
            );
            // When `wakeOn === "leaf"` is explicitly requested on a DAG batch, track batch IDs and mark
            // prerequisites as intermediate so routine completions don't wake until leaf tasks finish.
            if (Array.isArray(args.batch) && args.batch.length > 1 && args.wakeOn === "leaf") {
              identity.leafModeTaskIds = Array.from(
                new Set([...(identity.leafModeTaskIds || []), ...createdIds]),
              );
              const idSet = new Set(createdIds);
              const intermediateIds = new Set();
              for (const t of createdTasks) {
                const deps = Array.isArray(t?.task?.needs) ? t.task.needs : [];
                for (const depId of deps) {
                  if (idSet.has(depId)) intermediateIds.add(depId);
                }
              }
              if (intermediateIds.size > 0) {
                identity.intermediateTaskIds = Array.from(
                  new Set([...(identity.intermediateTaskIds || []), ...intermediateIds]),
                );
              }
            }
            this._persistIdentities();
          }
        }
        if (args.action === "create" && (Array.isArray(args.needs) || Array.isArray(args.batch))) {
          await this._syncLeafWatchers();
        }
        return res;
      }

      case "board_claim": {
        const res = await this.board.claim({ ...args, profile });
        const claimedId = res?.id ?? res?.task?.id;
        if (res?.claimed && claimedId && identity) {
          identity.claimedTaskIds = Array.from(
            new Set([...(identity.claimedTaskIds || []), claimedId]),
          );
          this._persistIdentities();
        }
        return res;
      }

      case "board_settle": {
        const res = await this.board.settle({ ...args, profile });
        if (["complete", "fail", "block", "release", "cancel"].includes(args.action) && args.id && identity) {
          identity.claimedTaskIds = (identity.claimedTaskIds || []).filter((id) => id !== args.id);
          this._persistIdentities();
        }
        if (["needs", "cancel", "complete"].includes(args.action)) {
          await this._syncLeafWatchers();
        }
        return res;
      }

      default:
        throw new Error(`Unknown board tool: ${name}`);
    }
  }

  async start() {
    ensureStateDir();
    if (fs.existsSync(PID_FILE)) {
      try {
        const prevPid = Number(fs.readFileSync(PID_FILE, "utf8").trim());
        if (prevPid !== process.pid && isPidAlive(prevPid)) {
          appendLog(`Bridge already running (pid ${prevPid}); exiting duplicate.`);
          process.exit(0);
        }
      } catch {}
    }
    fs.writeFileSync(PID_FILE, String(process.pid), "utf8");

    const me = await this.board.verifyLocalOnly();
    const origin = `http://${BRIDGE_HOST}:${BRIDGE_PORT}`;
    this.inspectorHandler = inspector({ board: this.board.rootBoard, basePath: "/" });

    appendLog(`Verified in-process local Board (${BOARD_DIR}) as ${me.actor} (@${me.handle})`);
    console.error(`[bridge] In-process local Board (${BOARD_DIR}) ready as ${me.actor} (@${me.handle})`);

    this._startGlobalBoardWatcher();
    this._reconcileInboxWatchers();
    this._startLeaseAndT3EventSync();

    this.server = http.createServer(async (req, res) => {
      try {
        const u = new URL(req.url || "/", origin);
        if (req.method === "GET" && u.pathname === "/health") {
          return sendJson(res, 200, { ok: true, ...this.getBridgeStatus() });
        }
        if (req.method === "GET" && u.pathname === "/api/wakes") {
          return sendJson(res, 200, { wakes: this.wakeLog });
        }
        if (req.method === "POST" && u.pathname === "/api/t3/auth/start") {
          const out = await this.t3.startLocalOAuth();
          return sendJson(res, 200, out);
        }
        if (req.method === "POST" && u.pathname === "/api/identities/prune") {
          const out = await this.pruneStaleIdentities();
          return sendJson(res, 200, { ok: true, ...out });
        }
        if (req.method === "POST" && u.pathname === "/api/tool") {
          const body = await readBody(req);
          const callerThreadId = req.headers["x-t3-thread-id"] || body.callerThreadId || "";
          const result = await this.executeTool(body.name, body.args || {}, String(callerThreadId));
          return sendJson(res, 200, { ok: true, result });
        }
        if (u.pathname === "/api/board" || u.pathname.startsWith("/api/board/")) {
          return await forwardWebHandler(this.board.rootBoard.fetch, origin, req, res);
        }
        // Serve the built-in Vercel Board Inspector UI at http://127.0.0.1:4100/
        return await forwardWebHandler(this.inspectorHandler, origin, req, res);
      } catch (err) {
        const status = err?.status && Number.isInteger(err.status) ? err.status : 400;
        sendJson(res, status, {
          ok: false,
          error: err?.message || String(err),
          code: err?.code || undefined,
          hint: err?.hint || undefined,
        });
      }
    });

    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(BRIDGE_PORT, BRIDGE_HOST, resolve);
    });
    const readyMsg = `Unified Board + Inspector + T3 Bridge listening on ${BRIDGE_URL} (T3 delivery: ${this.t3.getStatus().mode})`;
    appendLog(readyMsg);
    console.error(`[bridge] ${readyMsg}`);
  }

  async stop() {
    try {
      if (this.server) this.server.close();
    } catch {}
    await this.board.close();
    try {
      if (fs.existsSync(PID_FILE) && Number(fs.readFileSync(PID_FILE, "utf8").trim()) === process.pid) {
        fs.unlinkSync(PID_FILE);
      }
    } catch {}
  }
}

const daemon = new BoardT3BridgeDaemon();
process.on("uncaughtException", (err) => {
  appendLog(`Uncaught exception: ${err?.stack || err}`);
});
process.on("unhandledRejection", (err) => {
  appendLog(`Unhandled rejection: ${err?.stack || err}`);
});
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    daemon.stop().finally(() => process.exit(0));
  });
}
daemon.start().catch((err) => {
  appendLog(`Fatal startup error: ${err?.stack || err}`);
  console.error("[bridge] Fatal startup error:", err);
  process.exit(1);
});
