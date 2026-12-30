export interface CompactTask {
  state: string;
  owner?: string;
  for?: string | null;
  holder?: string;
  until?: string;
  needs?: string[];
  result?: unknown;
  reason?: unknown;
  blocked?: unknown;
}

export interface SummarizedMessage {
  id: string;
  channel: string;
  author: string;
  createdAt: string;
  text: string;
  re?: string;
  labels?: Record<string, string>;
  attachments?: string[];
  reactions?: Record<string, unknown>;
  task?: CompactTask;
  warning?: string;
}

export interface SummarizedThread {
  message: SummarizedMessage | null;
  replies: Array<SummarizedMessage | null>;
  newestMessageId: string | null;
  streamCursor?: string;
  earlierReplies?: number;
  schedules?: Array<{ id: string; text: string; nextAt: string | null }>;
}

export interface SummarizedInboxItem {
  thread: string;
  channel: string | null;
  unread: number;
  unreadFrom?: string;
  reasons?: string[];
  snoozedUntil?: string;
  taskNews?: unknown;
  root: SummarizedMessage | null;
  last?: SummarizedMessage | null;
}

export function authorOf(message: any): string {
  if (!message) return "unknown";
  return message.author?.handle ?? message.by?.profile ?? message.by?.actor ?? "unknown";
}

/**
 * Normalizes internal Board mention tokens like `@[local:user:pravi+lead-b]`
 * into readable `@pravi/lead-b` handles for consistent agent ergonomics.
 */
export function normalizeMentions(text: unknown): string {
  if (typeof text !== "string" || !text.includes("@[")) return String(text ?? "");
  return text
    .replace(/@\[board:client:([^\]]+)\]/g, (_, profile: string) => `@${profile}`)
    .replace(/@\[local:user:([^\]+]+)(?:\+([^\]]+))?\]/g, (_, principal: string, profile?: string) =>
      profile ? `@${principal}/${profile}` : `@${principal}`,
    );
}

function cleanLabels(
  labels: Record<string, string> | undefined,
  hasTask: boolean,
): Record<string, string> | undefined {
  if (!labels || typeof labels !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(labels)) {
    if (hasTask && k === "board.task") continue;
    out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function compactTask(task: any): CompactTask | undefined {
  if (!task) return undefined;
  const out: CompactTask = { state: task.state };
  if (task.owner) out.owner = task.owner;
  if (task.for) out.for = task.for;
  if (task.claim?.actor) out.holder = task.claim.actor;
  if (task.claim?.until) out.until = task.claim.until;
  if (Array.isArray(task.needs) && task.needs.length > 0) out.needs = task.needs;
  if (task.result != null) out.result = task.result;
  if (task.reason != null) out.reason = task.reason;
  if (task.blocked != null) out.blocked = task.blocked;
  return out;
}

/**
 * Matches Vercel's compact `summarize(message)` output shape,
 * omitting empty arrays/objects/nulls and redundant task labels to keep agent context lean.
 */
export function summarizeMessage(message: any): SummarizedMessage | null {
  if (!message) return null;
  const hasTask = message.task !== undefined;
  const out: SummarizedMessage = {
    id: message.id,
    channel: message.channel,
    author: authorOf(message),
    createdAt: message.createdAt,
    text: message.deleted ? "(deleted)" : normalizeMentions(message.text),
  };
  if (message.re != null) out.re = message.re;
  const labels = cleanLabels(message.labels, hasTask);
  if (labels) out.labels = labels;
  if (Array.isArray(message.attachments) && message.attachments.length > 0) {
    out.attachments = message.attachments.map((a: any) => a.name);
  }
  if (message.reactions && Object.keys(message.reactions).length > 0) {
    out.reactions = message.reactions;
  }
  if (hasTask) out.task = compactTask(message.task);
  return out;
}

/**
 * Ultra-lean mutation response for `board_settle` (no echoing full task prose/labels).
 */
export function summarizeTaskMutation(
  message: any,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  if (!message) return { ok: true, ...extra };
  const t = message.task || {};
  const out: Record<string, unknown> = {
    id: message.id,
    state: t.state ?? null,
    ...extra,
  };
  if (t.claim?.actor) out.holder = t.claim.actor;
  if (t.claim?.until && !out.until) out.until = t.claim.until;
  if (t.for != null) out.for = t.for;
  if (Array.isArray(t.needs) && t.needs.length > 0) out.needs = t.needs;
  if (t.result != null) out.result = t.result;
  if (t.reason != null) out.reason = t.reason;
  if (t.blocked != null) out.blocked = t.blocked;
  return out;
}

/**
 * Flat, lean response for `board_claim` (avoids nested `task.task.state` duplication).
 */
export function summarizeClaimedTask(message: any, until?: string): Record<string, unknown> {
  if (!message) return { claimed: false, task: null };
  const t = message.task || {};
  const labels = cleanLabels(message.labels, true);
  return {
    claimed: true,
    id: message.id,
    channel: message.channel,
    author: authorOf(message),
    state: t.state ?? "claimed",
    until,
    text: normalizeMentions(message.text),
    ...(Array.isArray(t.needs) && t.needs.length > 0 ? { needs: t.needs } : {}),
    ...(labels ? { labels } : {}),
  };
}

export function summarizeWritten(message: any): SummarizedMessage | null {
  const out = summarizeMessage(message);
  if (!out) return null;
  const unresolved = Array.isArray(message?.mentions)
    ? message.mentions.filter((m: any) => m.actor === null).map((m: any) => m.written)
    : [];
  if (unresolved.length > 0) {
    out.warning = `${unresolved.join(", ")} matched no one on the board, so it stayed plain text and notified no one.`;
  }
  return out;
}

export function summarizeThread(thread: any, latestLimit?: number): SummarizedThread {
  const allReplies = Array.isArray(thread.replies) ? thread.replies : [];
  const slice =
    latestLimit && allReplies.length > latestLimit
      ? allReplies.slice(allReplies.length - latestLimit)
      : allReplies;
  const earlierReplies = allReplies.length - slice.length;
  const newestMessageId = slice.length > 0 ? slice[slice.length - 1].id : thread.message?.id ?? null;
  const out: SummarizedThread = {
    message: summarizeMessage(thread.message),
    replies: slice.map(summarizeMessage),
    newestMessageId,
    streamCursor: thread.cursor,
  };
  if (earlierReplies > 0) out.earlierReplies = earlierReplies;
  if (Array.isArray(thread.schedules) && thread.schedules.length > 0) {
    out.schedules = thread.schedules.map((s: any) => ({
      id: s.id,
      text: s.text,
      nextAt: s.nextAt ?? s.at ?? null,
    }));
  }
  return out;
}

export function summarizeThreadSummary(summary: any): Record<string, unknown> {
  const out: Record<string, unknown> = {
    message: summarizeMessage(summary.message),
    replies: summary.replies ?? 0,
  };
  if (summary.last) out.last = summarizeMessage(summary.last);
  return out;
}

export function summarizeTaskSummary(summary: any, compact = false): Record<string, unknown> {
  const msg = summarizeMessage(summary.message);
  if (compact && msg) {
    const snippet =
      typeof msg.text === "string" && msg.text.length > 120
        ? `${msg.text.slice(0, 117)}...`
        : msg.text;
    return {
      id: msg.id,
      channel: msg.channel,
      state: msg.task?.state ?? null,
      ...(msg.task?.needs ? { needs: msg.task.needs } : {}),
      ...(msg.task?.holder ? { holder: msg.task.holder } : {}),
      ...(msg.task?.result != null ? { result: msg.task.result } : {}),
      snippet,
      replies: summary.replies ?? 0,
    };
  }
  return {
    ...msg,
    replies: summary.replies ?? 0,
  };
}

export function summarizeInboxItem(item: any): SummarizedInboxItem {
  const out: SummarizedInboxItem = {
    thread: item.thread,
    channel: item.first?.channel ?? null,
    unread: item.unread ?? 0,
    ...(item.unreadFrom ? { unreadFrom: item.unreadFrom } : {}),
    ...(Array.isArray(item.reasons) && item.reasons.length > 0 ? { reasons: item.reasons } : {}),
    ...(item.snoozedUntil ? { snoozedUntil: item.snoozedUntil } : {}),
    ...(item.taskNews ? { taskNews: item.taskNews } : {}),
    root: summarizeMessage(item.first),
  };
  if (item.last && item.last.id !== item.first?.id) {
    out.last = summarizeMessage(item.last);
  }
  return out;
}
