import { board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { BOARD_DIR, readJsonFile, writeJsonFile } from "./config.ts";
import {
  summarizeClaimedTask,
  summarizeInboxItem,
  summarizeMessage,
  summarizeTaskMutation,
  summarizeTaskSummary,
  summarizeThread,
  summarizeThreadSummary,
  summarizeWritten,
} from "./summarizers.ts";

const CLAIMS_FILE = "claims.json";

export interface HeldClaim {
  taskId: string;
  profile: string | null;
  epoch: number;
  token: string;
  until: string;
  savedAt: string;
}

export interface BoardReadArgs {
  messageId?: string;
  channel?: string;
  label?: string[];
  by?: string;
  text?: string;
  mentions?: string;
  after?: string;
  before?: string;
  limit?: number;
  profile?: string;
}

export interface BoardPostArgs {
  action?: "post" | "react" | "label";
  channel?: string;
  messageId?: string;
  text?: string;
  labels?: Record<string, string>;
  ifLatestMessageId?: string;
  idempotencyKey?: string;
  emoji?: string;
  remove?: boolean;
  set?: Record<string, string>;
  unset?: string[];
  if?: Record<string, string | null>;
  profile?: string;
}

export interface BoardInboxArgs {
  action?: string;
  unread?: boolean;
  read?: boolean;
  snoozed?: boolean;
  label?: Record<string, string>;
  limit?: number;
  before?: string;
  messageId?: string;
  channel?: string;
  thread?: string;
  until?: string | null;
  profile?: string;
}

export interface BoardTasksArgs {
  action?: "list" | "create";
  channel?: string;
  state?: string;
  label?: string[];
  owner?: string;
  for?: string | null;
  needs?: string[];
  limit?: number;
  latest?: boolean;
  compact?: boolean;
  text?: string;
  re?: string;
  labels?: Record<string, string>;
  claim?: boolean;
  lease?: number;
  batch?: Array<{
    key?: string;
    text: string;
    labels?: Record<string, string>;
    needs?: Array<string | { key: string }>;
    for?: string | null;
  }>;
  profile?: string;
}

export interface BoardClaimArgs {
  id?: string;
  channel?: string;
  label?: Record<string, string>;
  lease?: number;
  profile?: string;
}

export interface BoardSettleArgs {
  action: string;
  id: string;
  result?: string;
  reason?: string;
  kind?: string;
  lease?: number;
  actor?: string | null;
  needs?: string[];
  profile?: string;
}

export class LocalBoardOps {
  backend: ReturnType<typeof local>;
  rootBoard: any;
  claims: Record<string, HeldClaim>;
  localHandle: string | null = null;
  localPrincipal: string | null = null;

  constructor() {
    // Run @vercel/board's local SQLite backend directly in-process (zero external HTTP hops, zero cloud risk).
    this.backend = local({ dir: BOARD_DIR });
    this.rootBoard = board({ backend: this.backend, basePath: "/api/board" });
    this.claims = readJsonFile<Record<string, HeldClaim>>(CLAIMS_FILE, {});
  }

  async close(): Promise<void> {
    try {
      await this.backend?.close();
    } catch {}
  }

  async verifyLocalOnly(): Promise<{ actor: string; handle: string; principal: string }> {
    const me = await this.rootBoard.me();
    const actor = String(me.actor || "");
    if (!actor.startsWith("board:client") && !actor.startsWith("local:")) {
      throw new Error(
        `Safety abort: board() resolved to non-local actor "${actor}". Expected in-process local backend.`,
      );
    }
    this.localHandle = me.handle;
    this.localPrincipal = me.principal;
    return me;
  }

  mentionForProfile(profile?: string): string {
    const clean = String(profile || "").trim();
    if (!clean) return `@${this.localHandle || "client"}`;
    if (clean.startsWith("@")) return clean;
    if (clean.includes("/")) return `@${clean}`;
    if (String(this.localPrincipal || "").startsWith("board:client")) {
      return `@${clean}`;
    }
    return `@${this.localHandle}/${clean}`;
  }

  forProfile(profile?: string): any {
    if (!profile) return this.rootBoard;
    const clean = String(profile).trim();
    if (!clean) return this.rootBoard;
    return this.rootBoard.as(clean);
  }

  private _claimKey(taskId: string, profile?: string): string {
    const p = profile ? String(profile).trim().toLowerCase() : "__user__";
    return `${taskId}::${p}`;
  }

  private _saveClaim(
    taskId: string,
    profile: string | undefined,
    claim: { epoch: number; token: string; until: string },
  ): void {
    this.claims[this._claimKey(taskId, profile)] = {
      taskId,
      profile: profile || null,
      epoch: claim.epoch,
      token: claim.token,
      until: claim.until,
      savedAt: new Date().toISOString(),
    };
    writeJsonFile(CLAIMS_FILE, this.claims);
  }

  getClaim(taskId: string, profile?: string): HeldClaim | null {
    return this.claims[this._claimKey(taskId, profile)] || null;
  }

  private _deleteClaim(taskId: string, profile?: string): void {
    const key = this._claimKey(taskId, profile);
    if (key in this.claims) {
      delete this.claims[key];
      writeJsonFile(CLAIMS_FILE, this.claims);
    }
  }

  getAllHeldClaims(): HeldClaim[] {
    return Object.values(this.claims);
  }

  async read({
    messageId,
    channel,
    label,
    by,
    text,
    mentions,
    after,
    before,
    limit,
    profile,
  }: BoardReadArgs = {}): Promise<any> {
    if (messageId) {
      const cap = limit ?? 50;
      const thread = await this.rootBoard.thread(messageId, {
        ...(after ? { after } : {}),
        limit: cap,
      });
      return summarizeThread(thread, cap);
    }
    if (channel) {
      const page = await this.rootBoard.threads({
        channel,
        ...(label ? { label } : {}),
        ...(by ? { by } : {}),
        ...(text ? { text } : {}),
        ...(mentions ? { mentions } : {}),
        ...(after ? { after } : {}),
        ...(before ? { before } : {}),
        limit: limit ?? 20,
      });
      return {
        cursor: page.cursor,
        ...(page.older ? { older: page.older } : {}),
        threads: page.threads.map(summarizeThreadSummary),
      };
    }
    const [me, channelsPage, actorsPage] = await Promise.all([
      this.forProfile(profile).me(),
      this.rootBoard.channels({ limit: 100 }),
      this.rootBoard.actors({ limit: 100 }),
    ]);
    return {
      me: {
        actor: me.actor,
        handle: me.handle,
        profile: me.profile ?? profile ?? me.handle,
        mention: `@${me.handle}`,
      },
      channels: (channelsPage.channels || []).map((c: any) => ({
        path: c.path,
        ...(c.threads !== undefined ? { threads: c.threads } : {}),
        ...(c.messages !== undefined ? { messages: c.messages } : {}),
      })),
      actors: (actorsPage.actors || []).map((a: any) => ({
        handle: a.handle,
        mention: `@${a.handle}`,
        profile: a.handle?.includes("/") ? a.handle.split("/").slice(1).join("/") : a.handle,
        kind: a.kind,
        id: a.id,
      })),
    };
  }

  async post({
    action = "post",
    channel,
    messageId,
    text,
    labels,
    ifLatestMessageId,
    idempotencyKey,
    emoji,
    remove,
    set,
    unset,
    if: labelIf,
    profile,
  }: BoardPostArgs): Promise<any> {
    const client = this.forProfile(profile);
    if (action === "react") {
      if (!messageId || !emoji) {
        throw new Error("board_post(action: 'react') requires `messageId` and `emoji`");
      }
      await client.react(messageId, emoji, ...(remove !== undefined ? [{ remove }] : []));
      return { ok: true, messageId, emoji, removed: Boolean(remove) };
    }
    if (action === "label") {
      if (!messageId) {
        throw new Error("board_post(action: 'label') requires `messageId`");
      }
      if (!set && (!Array.isArray(unset) || unset.length === 0)) {
        throw new Error("board_post(action: 'label') requires `set` and/or `unset`");
      }
      await client.label(messageId, {
        ...(set ? { set } : {}),
        ...(Array.isArray(unset) && unset.length > 0 ? { unset } : {}),
        ...(labelIf ? { if: labelIf } : {}),
      });
      return {
        ok: true,
        messageId,
        ...(set ? { set } : {}),
        ...(Array.isArray(unset) && unset.length > 0 ? { unset } : {}),
      };
    }
    if (!text) {
      throw new Error("board_post requires `text` when posting or replying");
    }
    if (messageId) {
      const msg = await client.reply(messageId, {
        text,
        ...(ifLatestMessageId ? { after: ifLatestMessageId } : {}),
        ...(idempotencyKey ? { id: idempotencyKey } : {}),
        ...(labels ? { labels } : {}),
        noSync: true,
      });
      return summarizeWritten(msg);
    }
    if (!channel) throw new Error("board_post requires `channel` (new thread) or `messageId` (reply)");
    const msg = await client.post(channel, {
      text,
      ...(labels ? { labels } : {}),
      ...(idempotencyKey ? { id: idempotencyKey } : {}),
      noSync: true,
    });
    return summarizeWritten(msg);
  }

  async inbox({
    action = "list",
    unread,
    read,
    snoozed,
    label,
    limit,
    before,
    messageId,
    channel,
    thread,
    until,
    profile,
  }: BoardInboxArgs = {}): Promise<any> {
    const box = this.forProfile(profile).inbox;
    switch (action) {
      case "list": {
        const page = await box.items({
          ...(unread !== undefined ? { unread } : {}),
          ...(read !== undefined ? { read } : {}),
          ...(snoozed !== undefined ? { snoozed } : {}),
          ...(label ? { label } : {}),
          limit: limit ?? 20,
          ...(before ? { before } : {}),
        });
        return {
          cursor: page.cursor,
          ...(page.older ? { older: page.older } : {}),
          items: (page.items || []).map(summarizeInboxItem),
        };
      }
      case "mark_read": {
        if (!messageId) throw new Error("mark_read requires `messageId`");
        const item = await box.mark(messageId, { unread: false });
        return { ok: true, item: summarizeInboxItem(item) };
      }
      case "mark_unread": {
        if (!messageId) throw new Error("mark_unread requires `messageId`");
        const item = await box.mark(messageId, { unread: true });
        return { ok: true, item: summarizeInboxItem(item) };
      }
      case "follow":
        if (channel) return await box.follow({ channel });
        if (thread || messageId) return await box.follow({ thread: thread || messageId });
        throw new Error("follow requires `channel` or `thread`/`messageId`");
      case "unfollow":
        if (channel) return await box.unfollow({ channel });
        if (thread || messageId) return await box.unfollow({ thread: thread || messageId });
        throw new Error("unfollow requires `channel` or `thread`/`messageId`");
      case "follows":
        return await box.follows();
      case "snooze": {
        if (!messageId) throw new Error("snooze requires `messageId`");
        const item = await box.snooze(messageId, until ?? null);
        return { ok: true, item: summarizeInboxItem(item) };
      }
      default:
        throw new Error(`Unknown board_inbox action: ${action}`);
    }
  }

  async tasks({
    action = "list",
    channel,
    state,
    label,
    owner,
    for: assignee,
    needs,
    limit,
    latest,
    compact,
    text,
    re,
    labels,
    claim,
    lease,
    batch,
    profile,
  }: BoardTasksArgs = {}): Promise<any> {
    if (action === "list") {
      const page = await this.rootBoard.tasks.list({
        ...(channel ? { channel } : {}),
        ...(state ? { state } : {}),
        ...(label ? { label } : {}),
        ...(owner ? { owner } : {}),
        ...(assignee ? { for: assignee } : {}),
        ...(needs ? { needs: Array.isArray(needs) ? needs[0] : needs } : {}),
        limit: limit ?? 50,
        ...(latest !== undefined ? { latest } : {}),
      });
      return {
        streamCursor: page.cursor,
        tasks: (page.tasks || []).map((t: any) => summarizeTaskSummary(t, Boolean(compact))),
      };
    }

    if (action === "create") {
      const client = this.forProfile(profile);
      if (Array.isArray(batch) && batch.length > 0) {
        if (!channel) throw new Error("Batch task creation requires `channel`");
        const specs = batch.map((t) => ({
          ...(t.key ? { key: t.key } : {}),
          text: t.text,
          ...(t.labels ? { labels: t.labels } : {}),
          ...(t.needs ? { needs: t.needs } : {}),
          ...(t.for ? { for: t.for } : {}),
          noSync: true,
        }));
        const created = await client.tasks.createMany(channel, specs);
        return { tasks: created.map(summarizeMessage) };
      }
      if (re) {
        const res = await client.tasks.create(
          { re },
          {
            ...(needs ? { needs } : {}),
            ...(assignee !== undefined ? { for: assignee } : {}),
            ...(claim !== undefined ? { claim } : {}),
            ...(lease !== undefined ? { lease } : {}),
          },
        );
        if (res.claim) this._saveClaim(res.task.id, profile, res.claim);
        return {
          task: summarizeMessage(res.task),
          ...(res.claim ? { claimed: true, until: res.claim.until } : {}),
        };
      }
      if (!channel || !text) {
        throw new Error("board_tasks(action: 'create') requires `channel` and `text` (or `re` / `batch`)");
      }
      const res = await client.tasks.create(channel, {
        text,
        ...(labels ? { labels } : {}),
        ...(needs ? { needs } : {}),
        ...(assignee !== undefined ? { for: assignee } : {}),
        ...(claim !== undefined ? { claim } : {}),
        ...(lease !== undefined ? { lease } : {}),
        noSync: true,
      });
      if (res.claim) this._saveClaim(res.task.id, profile, res.claim);
      const out = summarizeWritten({ ...res.task, mentions: res.mentions });
      return res.claim ? { task: out, claimed: true, until: res.claim.until } : out;
    }

    throw new Error(`Unknown board_tasks action: ${action}`);
  }

  async claim({ id, channel, label, lease, profile }: BoardClaimArgs): Promise<Record<string, unknown>> {
    const client = this.forProfile(profile);
    let claimed: any;
    if (id) {
      claimed = await client.tasks.claim(id, { ...(lease ? { lease } : {}) });
    } else if (channel) {
      claimed = await client.tasks.claim({
        channel,
        ...(label ? { label } : {}),
        ...(lease ? { lease } : {}),
      });
    } else {
      throw new Error("board_claim requires `id` or `channel`");
    }
    if (!claimed) return { claimed: false, id: null };
    this._saveClaim(claimed.task.id, profile, claimed);
    return summarizeClaimedTask(claimed.task, claimed.until);
  }

  async settle({
    action,
    id,
    result,
    reason,
    kind,
    lease,
    actor,
    needs,
    profile,
  }: BoardSettleArgs): Promise<Record<string, unknown>> {
    const client = this.forProfile(profile);
    const heldProof = this.getClaim(id, profile);

    const requireHeld = () => {
      if (!heldProof) {
        throw new Error(
          `You hold no claim on task #${id} as profile "${profile}". Claim it first with board_claim.`,
        );
      }
      return client.tasks.held(id, { epoch: heldProof.epoch, token: heldProof.token });
    };

    switch (action) {
      case "renew": {
        const res = await requireHeld().renew(lease);
        this._saveClaim(id, profile, res);
        return summarizeTaskMutation(res.task, { until: res.until });
      }
      case "complete": {
        const task = await requireHeld().complete(result);
        this._deleteClaim(id, profile);
        return summarizeTaskMutation(task);
      }
      case "fail": {
        const task = await requireHeld().fail(reason || "failed");
        this._deleteClaim(id, profile);
        return summarizeTaskMutation(task);
      }
      case "release": {
        const task = await requireHeld().release();
        this._deleteClaim(id, profile);
        return summarizeTaskMutation(task);
      }
      case "block": {
        if (heldProof) {
          const task = await requireHeld().block(reason || "blocked", {
            ...(kind ? { kind } : {}),
          });
          this._deleteClaim(id, profile);
          return summarizeTaskMutation(task);
        }
        return summarizeTaskMutation(
          await client.tasks.block(id, reason || "blocked", { ...(kind ? { kind } : {}) }),
        );
      }
      case "unblock":
        return summarizeTaskMutation(await client.tasks.unblock(id));
      case "reopen":
        return summarizeTaskMutation(await client.tasks.reopen(id));
      case "assign":
        return summarizeTaskMutation(await client.tasks.assign(id, actor ?? null));
      case "needs":
        return summarizeTaskMutation(await client.tasks.needs(id, needs || []));
      case "cancel":
        this._deleteClaim(id, profile);
        return summarizeTaskMutation(await client.tasks.cancel(id, reason || "canceled"));
      default:
        throw new Error(`Unknown board_settle action: ${action}`);
    }
  }
}
