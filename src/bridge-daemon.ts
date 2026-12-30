import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { inspector } from "@vercel/board/inspect";
import { LocalBoardOps } from "./board-ops.ts";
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
} from "./config.ts";
import {
  appendLog,
  forwardWebHandler,
  isPidAlive,
  quietSqliteWarning,
  readBody,
  sendJson,
} from "./http-utils.ts";
import { authorOf } from "./summarizers.ts";
import { type BoardT3Status, LocalT3Client } from "./t3-client.ts";

quietSqliteWarning();

const IDENTITIES_FILE = "identities.json";
const WAKES_FILE = "wake-log.json";
const PID_FILE = path.join(STATE_DIR, "bridge.pid");
const MAX_WAKE_LOG = 100;
const DEFAULT_COALESCE_MS = 3000;

export interface IdentityRecord {
  threadId: string;
  profile: string;
  muted: boolean;
  mutedReason: "manual" | "idle" | null;
  watchedTaskIds: string[];
  leafModeTaskIds: string[];
  intermediateTaskIds: string[];
  claimedTaskIds: string[];
  coalesceMs: number;
  createdAt: string;
  lastSeenAt: string;
}

export interface PendingWakeItem {
  priority: "urgent" | "ping";
  urgentDelivery: "auto" | "immediate";
  kind: string;
  threadId?: string;
  from?: string;
  summary?: string;
  dedupeKey?: string;
  urgentText?: string;
}

export interface WakeEntry {
  at: string;
  t3ThreadId: string;
  priority: "urgent" | "ping";
  urgentDelivery?: "auto" | "immediate";
  mode: "auto" | "restart";
  count: number;
  kinds: string[];
  via?: string;
  ok: boolean;
  error?: string;
  preview: string;
}

interface InboxWatcherState {
  abort: AbortController;
  status: string;
  lastCursor: string | null;
}

interface CallerIdentity {
  mode: "locked-thread";
  threadId: string;
  profile: string;
  identity: IdentityRecord;
}

function actorMatchesProfile(actor: any, profile: string, localPrincipal: string | null): boolean {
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

function slugifyProfile(raw: string | null, threadId: string): string {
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
  board = new LocalBoardOps();
  t3 = new LocalT3Client();
  identities = new Map<string, IdentityRecord>();
  profileToThread = new Map<string, string>();
  inboxWatchers = new Map<string, InboxWatcherState>();
  globalWatchAbort: AbortController | null = null;
  globalWatchStatus = "starting";
  pendingWakes = new Map<
    string,
    { timer: ReturnType<typeof setTimeout> | null; items: PendingWakeItem[] }
  >();
  recentUrgentByThread = new Map<string, number>();
  seenEvents = new Set<string>();
  wakeLog: WakeEntry[];
  leaseTimer: ReturnType<typeof setInterval> | null = null;
  pruneTimer: ReturnType<typeof setInterval> | null = null;
  server: http.Server | null = null;
  inspectorHandler: ((req: Request) => Promise<Response> | Response) | null = null;

  constructor() {
    this.wakeLog = readJsonFile<WakeEntry[]>(WAKES_FILE, []);
    const saved = readJsonFile<IdentityRecord[]>(IDENTITIES_FILE, []);
    for (const rec of Array.isArray(saved) ? saved : []) {
      if (rec?.threadId && rec?.profile) {
        this.identities.set(rec.threadId, rec);
        this.profileToThread.set(rec.profile.toLowerCase(), rec.threadId);
      }
    }
  }

  private _persistIdentities(): void {
    writeJsonFile(IDENTITIES_FILE, Array.from(this.identities.values()));
  }

  private _recordWake(entry: Omit<WakeEntry, "at">): void {
    this.wakeLog.unshift({ at: new Date().toISOString(), ...entry });
    if (this.wakeLog.length > MAX_WAKE_LOG) this.wakeLog.length = MAX_WAKE_LOG;
    writeJsonFile(WAKES_FILE, this.wakeLog);
  }

  private _markSeen(key: string): boolean {
    if (this.seenEvents.has(key)) return false;
    this.seenEvents.add(key);
    if (this.seenEvents.size > 4000) {
      const iter = this.seenEvents.values();
      for (let i = 0; i < 1000; i++) {
        const next = iter.next().value;
        if (next !== undefined) this.seenEvents.delete(next);
      }
    }
    return true;
  }

  /**
   * Resolves caller identity strictly from T3 Code's injected `T3CODE_THREAD_ID`.
   */
  async resolveCaller(callerThreadId: string): Promise<CallerIdentity> {
    const cleanId = String(callerThreadId || "").trim();
    if (!cleanId) {
      throw new Error(
        "Missing T3CODE_THREAD_ID from T3 Code. Run this MCP server inside T3 Code v0.1.18+ with non-eager stdio.",
      );
    }
    const rec = await this.ensureIdentityForThread(cleanId);
    return {
      mode: "locked-thread",
      threadId: rec.threadId,
      profile: rec.profile,
      identity: rec,
    };
  }

  async ensureIdentityForThread(t3ThreadId: string): Promise<IdentityRecord> {
    const cleanId = String(t3ThreadId || "").trim();
    const existing = this.identities.get(cleanId);
    if (existing) return existing;

    let title: string | null = null;
    try {
      const threadInfo = await this.t3.callMcpTool<{ thread?: { title?: string } }>("t3_thread_read", {
        threadId: cleanId,
        limit: 1,
      });
      title = threadInfo?.thread?.title || null;
    } catch {}
    let profile = slugifyProfile(title, cleanId);
    if (this.profileToThread.has(profile.toLowerCase())) {
      profile = `${profile}-${crypto.randomBytes(2).toString("hex")}`;
    }

    const record: IdentityRecord = {
      threadId: cleanId,
      profile,
      muted: false,
      mutedReason: null,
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

  private _recordUrgentSuppression(t3ThreadId: string, boardThreadId?: string): void {
    if (!t3ThreadId || !boardThreadId) return;
    const now = Date.now();
    this.recentUrgentByThread.set(`${t3ThreadId}::${boardThreadId}`, now);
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

  private _queueWake(
    t3ThreadId: string,
    item: PendingWakeItem,
    coalesceMs = DEFAULT_COALESCE_MS,
  ): void {
    if (!t3ThreadId) return;
    const identity = this.identities.get(t3ThreadId);
    if (identity?.muted) return;

    if (item.dedupeKey && !this._markSeen(`${t3ThreadId}::${item.dedupeKey}`)) {
      return;
    }
    if (item.priority === "urgent") {
      this._recordUrgentSuppression(t3ThreadId, item.threadId);
      this._sendImmediateUrgent(t3ThreadId, item).catch((err) => {
        console.error(`[bridge] urgent wake failed for ${t3ThreadId}:`, (err as Error)?.message || err);
      });
      return;
    }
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
        console.error(`[bridge] flushPing failed for ${t3ThreadId}:`, (err as Error)?.message || err);
      });
    }, Math.max(200, Math.min(coalesceMs, 10_000)));
  }

  private async _sendImmediateUrgent(t3ThreadId: string, item: PendingWakeItem): Promise<void> {
    const t3Mode = item.urgentDelivery === "immediate" ? "restart" : "auto";
    const label = t3Mode === "restart" ? "Board (urgent/immediate)" : "Board (urgent)";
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
        error: (err as Error)?.message || String(err),
        preview: message.slice(0, 200),
      });
      console.error(`[bridge] Failed urgent wake for ${t3ThreadId}:`, (err as Error)?.message || err);
    }
  }

  private async _flushPing(t3ThreadId: string): Promise<void> {
    const bucket = this.pendingWakes.get(t3ThreadId);
    if (!bucket || bucket.items.length === 0) return;
    this.pendingWakes.delete(t3ThreadId);
    const items = bucket.items;

    const byThread = new Map<string, PendingWakeItem>();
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
        error: (err as Error)?.message || String(err),
        preview: message.slice(0, 200),
      });
      console.error(`[bridge] Failed ping for ${t3ThreadId}:`, (err as Error)?.message || err);
    }
  }

  private _reconcileInboxWatchers(): void {
    const needed = new Set<string>();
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

  private _startInboxWatcher(profileLower: string): void {
    const abort = new AbortController();
    const state: InboxWatcherState = { abort, status: "connecting", lastCursor: null };
    this.inboxWatchers.set(profileLower, state);

    (async () => {
      const client = this.board.forProfile(profileLower);
      try {
        const initial = await client.inbox.poll({}, abort.signal);
        state.lastCursor = initial.cursor;
      } catch (err) {
        if (abort.signal.aborted) return;
        console.error(`[bridge] inbox init poll failed for ${profileLower}:`, (err as Error)?.message || err);
      }

      while (!abort.signal.aborted) {
        try {
          for await (const ev of client.inbox.events(
            state.lastCursor ? { after: state.lastCursor } : {},
            {
              signal: abort.signal,
              onState: (s: string) => {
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
        } catch {
          if (abort.signal.aborted) break;
          state.status = "retrying";
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
    })();
  }

  private _startGlobalBoardWatcher(): void {
    const abort = new AbortController();
    this.globalWatchAbort = abort;

    (async () => {
      let lastCursor: string | null = null;
      try {
        const init = await this.board.rootBoard.poll({ all: false }, abort.signal);
        lastCursor = init.cursor;
      } catch (err) {
        if (!abort.signal.aborted) {
          console.error("[bridge] global poll init failed:", (err as Error)?.message || err);
        }
      }

      while (!abort.signal.aborted) {
        try {
          for await (const ev of this.board.rootBoard.events(
            lastCursor ? { after: lastCursor } : {},
            {
              signal: abort.signal,
              onState: (s: string) => {
                this.globalWatchStatus = s;
              },
            },
          )) {
            if (abort.signal.aborted) break;
            if (ev.cursor) lastCursor = ev.cursor;
            await this._handleGlobalBoardEvent(ev);
          }
        } catch {
          if (abort.signal.aborted) break;
          this.globalWatchStatus = "retrying";
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
    })();
  }

  private async _handleGlobalBoardEvent(ev: any): Promise<void> {
    const msg = ev.message;
    if (!msg) return;
    const evType = String(ev.type || "");
    if (!evType.startsWith("task.")) return;

    const rootId = msg.re || msg.id;
    const taskState = msg.task?.state;
    const wakeStates = new Set(["completed", "failed", "blocked", "canceled"]);
    if (taskState && !wakeStates.has(taskState)) return;

    const actor = ev.actor || msg.by;
    const fromWho = authorOf({ ...msg, ...(ev.actor ? { author: ev.actor } : {}) });

    for (const rec of this.identities.values()) {
      if (rec.muted) continue;
      if (!Array.isArray(rec.watchedTaskIds) || !rec.watchedTaskIds.includes(rootId)) continue;
      if (actorMatchesProfile(actor, rec.profile, this.board.localPrincipal)) continue;

      const isUrgent = taskState === "blocked" || taskState === "failed";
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

  private _startLeaseAndT3EventSync(): void {
    this.leaseTimer = setInterval(async () => {
      const now = Date.now();
      for (const rec of this.identities.values()) {
        if (!Array.isArray(rec.claimedTaskIds) || rec.claimedTaskIds.length === 0) continue;
        for (const taskId of [...rec.claimedTaskIds]) {
          const claim = this.board.getClaim(taskId, rec.profile);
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
              console.error(`[bridge] Lease renewal failed for #${taskId}:`, (err as Error)?.message || err);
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
            if (!this.board.getClaim(taskId, rec.profile)) continue;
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

  private _startIdentityPruning(): void {
    const runSweep = () => {
      this.pruneStaleIdentities().catch((err) => {
        console.error("[bridge] identity prune failed:", (err as Error)?.message || err);
      });
    };
    setTimeout(runSweep, 30_000);
    this.pruneTimer = setInterval(runSweep, 5 * 60_000);
  }

  async pruneStaleIdentities(): Promise<{
    pruned: Array<{ threadId: string; profile: string }>;
    muted: Array<{ threadId: string; profile: string }>;
    remaining: number;
  }> {
    const now = Date.now();
    const IDLE_MUTE_MS = 24 * 60 * 60 * 1000;
    const IDLE_DELETE_MS = 7 * 24 * 60 * 60 * 1000;
    const pruned: Array<{ threadId: string; profile: string }> = [];
    const muted: Array<{ threadId: string; profile: string }> = [];
    let changed = false;

    for (const [tid, rec] of Array.from(this.identities.entries())) {
      const hasClaims = Array.isArray(rec.claimedTaskIds) && rec.claimedTaskIds.length > 0;
      if (hasClaims) continue;

      let shouldDelete = false;
      if (this.t3.getStatus().oauthConnected) {
        try {
          const info = await this.t3.callMcpTool<{ thread?: { archived?: boolean } }>("t3_thread_read", {
            threadId: tid,
            limit: 1,
          });
          const t = info?.thread;
          if (!t || t.archived === true) {
            shouldDelete = true;
          }
        } catch (err) {
          const msg = String((err as Error)?.message || "");
          if (/thread_not_found|not found|no longer available|unknown thread|404/i.test(msg)) {
            shouldDelete = true;
          }
        }
      }

      const lastMs = Date.parse(rec.lastSeenAt || rec.createdAt || "") || 0;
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
        rec.mutedReason = "idle";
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

  private async _syncLeafWatchers(): Promise<void> {
    const leafOwners = Array.from(this.identities.values()).filter(
      (rec) => Array.isArray(rec.leafModeTaskIds) && rec.leafModeTaskIds.length > 0,
    );
    if (leafOwners.length === 0) return;

    let openTasks: any[] = [];
    try {
      const page = await this.board.rootBoard.tasks.list({ state: "all", limit: 100 });
      openTasks = (page.tasks || [])
        .map((t: any) => t.message || t)
        .filter((m: any) => {
          const st = m?.task?.state;
          return st && !["completed", "canceled"].includes(st);
        });
    } catch {
      return;
    }

    const activePrereqs = new Set<string>();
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

  private _withAuthWarning<T>(result: T): T {
    const warning = this.t3.getStatus().authWarning;
    if (!warning || !result || typeof result !== "object") return result;
    return { ...result, authWarning: warning };
  }

  getBridgeStatus(): {
    boardUrl: string;
    boardInspectorUrl: string;
    localHandle: string | null;
    globalBoardStream: string;
    inboxWatchers: Record<string, { status: string; lastCursor: string | null }>;
    t3: BoardT3Status;
    identities: IdentityRecord[];
    heldClaims: Array<{ taskId: string; profile: string | null; until: string }>;
    recentWakes: WakeEntry[];
  } {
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
      identities: Array.from(this.identities.values()),
      heldClaims: this.board.getAllHeldClaims().map((c) => ({
        taskId: c.taskId,
        profile: c.profile,
        until: c.until,
      })),
      recentWakes: this.wakeLog.slice(0, 20),
    };
  }

  async executeTool(name: string, args: Record<string, any> = {}, callerThreadId: string): Promise<any> {
    const caller = await this.resolveCaller(callerThreadId);
    const { profile, identity, mode: identityMode } = caller;
    const isMuteAction = name === "board_inbox" && args.action === "mute";

    identity.lastSeenAt = new Date().toISOString();
    if (identity.muted && identity.mutedReason === "idle" && !isMuteAction) {
      identity.muted = false;
      identity.mutedReason = null;
      this._persistIdentities();
      this._reconcileInboxWatchers();
    }

    switch (name) {
      case "board_read": {
        const res = await this.board.read({ ...args, profile });
        if (res?.me) {
          res.me.identityMode = identityMode;
          if (identity?.muted) {
            res.me.muted = true;
            res.me.mutedReason = identity.mutedReason || "manual";
          }
        }
        return this._withAuthWarning(res);
      }

      case "board_post":
        return await this.board.post({ ...args, profile });

      case "board_inbox": {
        if (args.action === "mute") {
          identity.muted = true;
          identity.mutedReason = "manual";
          this._persistIdentities();
          this._reconcileInboxWatchers();
          return { ok: true, muted: true, mutedReason: "manual", profile };
        }
        if (args.action === "unmute") {
          identity.muted = false;
          identity.mutedReason = null;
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
        if (args.action === "create") {
          const createdTasks = Array.isArray(res?.tasks)
            ? res.tasks
            : res?.task
              ? [res.task]
              : res?.id
                ? [res]
                : [];
          const createdIds = createdTasks.map((t: any) => t.id).filter(Boolean) as string[];
          if (createdIds.length > 0) {
            identity.watchedTaskIds = Array.from(
              new Set([...(identity.watchedTaskIds || []), ...createdIds]),
            );
            if (Array.isArray(args.batch) && args.batch.length > 1 && args.wakeOn === "leaf") {
              identity.leafModeTaskIds = Array.from(
                new Set([...(identity.leafModeTaskIds || []), ...createdIds]),
              );
              const idSet = new Set(createdIds);
              const intermediateIds = new Set<string>();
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
        const claimedId = (res?.id ?? (res?.task as any)?.id) as string | undefined;
        if (res?.claimed && claimedId) {
          identity.claimedTaskIds = Array.from(
            new Set([...(identity.claimedTaskIds || []), claimedId]),
          );
          this._persistIdentities();
        }
        return res;
      }

      case "board_settle": {
        const res = await this.board.settle({ action: args.action, id: args.id, ...args, profile });
        if (["complete", "fail", "block", "release", "cancel"].includes(args.action) && args.id) {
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

  async start(): Promise<void> {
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

    const server = http.createServer(async (req, res) => {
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
        return await forwardWebHandler(this.inspectorHandler!, origin, req, res);
      } catch (err) {
        const e = err as { status?: number; message?: string; code?: string; hint?: string };
        const status = e?.status && Number.isInteger(e.status) ? e.status : 400;
        sendJson(res, status, {
          ok: false,
          error: e?.message || String(err),
          code: e?.code || undefined,
          hint: e?.hint || undefined,
        });
      }
    });
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(BRIDGE_PORT, BRIDGE_HOST, resolve);
    });
    const readyMsg = `Unified Board + Inspector + T3 Bridge listening on ${BRIDGE_URL} (T3 delivery: ${this.t3.getStatus().mode})`;
    appendLog(readyMsg);
    console.error(`[bridge] ${readyMsg}`);
  }

  async stop(): Promise<void> {
    if (this.leaseTimer) clearInterval(this.leaseTimer);
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    for (const bucket of this.pendingWakes.values()) {
      if (bucket.timer) clearTimeout(bucket.timer);
    }
    this.pendingWakes.clear();
    if (this.globalWatchAbort) this.globalWatchAbort.abort();
    for (const watcher of this.inboxWatchers.values()) {
      watcher.abort.abort();
    }
    this.inboxWatchers.clear();
    this.t3.stopEventStream();
    await this.t3.resetConnection();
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
  appendLog(`Unhandled rejection: ${(err as Error)?.stack || err}`);
});
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    daemon.stop().finally(() => process.exit(0));
  });
}
daemon.start().catch((err) => {
  appendLog(`Fatal startup error: ${(err as Error)?.stack || err}`);
  console.error("[bridge] Fatal startup error:", err);
  process.exit(1);
});
