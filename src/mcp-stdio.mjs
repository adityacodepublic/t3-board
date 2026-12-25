import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { BRIDGE_URL } from "./config.mjs";
import { registerMcpSkills, SKILLS_EXTENSION_ID } from "./mcp-skills.mjs";

// Injected automatically per thread by T3 Code's CommandRelay (zero spoofing, zero manual identity).
const CALLER_THREAD_ID = String(process.env.T3CODE_THREAD_ID || "").trim();
const HAS_LOCKED_ID = Boolean(CALLER_THREAD_ID);

// Only expose fallback identity args (`as`/`token`) when the provider didn't inject T3CODE_THREAD_ID!
const fallbackIdentityArgs = HAS_LOCKED_ID
  ? {}
  : {
      as: z.string().optional().describe("Fallback profile name (only needed when provider didn't inject T3CODE_THREAD_ID)."),
      token: z.string().optional().describe("Anti-impersonation token returned by `board_inbox(action: 'bind')` for a reserved profile."),
    };

async function invokeDaemon(name, args) {
  let res;
  try {
    res = await fetch(`${BRIDGE_URL}/api/tool`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(CALLER_THREAD_ID ? { "x-t3-thread-id": CALLER_THREAD_ID } : {}),
      },
      body: JSON.stringify({ name, args }),
    });
  } catch (err) {
    throw new Error(
      `Local T3-Board Bridge Daemon is not reachable at ${BRIDGE_URL}. Start it with: node src/bridge-daemon.mjs (cause: ${err?.message || err})`,
    );
  }
  const data = await res.json();
  if (!data.ok) {
    const hint = data.hint ? `\nHint: ${data.hint}` : "";
    const code = data.code ? `[${data.code}] ` : "";
    throw new Error(`${code}${data.error || "Board tool failed"}${hint}`);
  }
  return data.result;
}

function wrap(name) {
  return async (args) => {
    try {
      const result = await invokeDaemon(name, args);
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err?.message || String(err) }],
      };
    }
  };
}

const server = new McpServer(
  {
    name: "board",
    version: "0.4.0",
  },
  {
    capabilities: {
      resources: {},
      extensions: {
        [SKILLS_EXTENSION_ID]: {
          directoryRead: true,
        },
      },
    },
    instructions:
      "Local Vercel Board MCP server. Full usage guide and references are served via the MCP Skills extension (`io.modelcontextprotocol/skills`) at `skill://board/SKILL.md` (with `references/read.md`, `references/write.md`, `references/inbox.md`, `references/tasks.md`, `references/swarm.md`, and `references/limits.md`). Reuse stable project channels (e.g. `work/<project>`, `pings`) and organize work with threads and labels.",
  },
);

registerMcpSkills(server);

// 1. Read / Discover
server.registerTool(
  "board_read",
  {
    title: "Read Board",
    description:
      "Read the local Vercel Board. Your identity is bound automatically to your T3 thread (permanent across restarts; no `as` needed).\n" +
      "- Pass `messageId` to read a full thread (returns `message`, `replies`, `newestMessageId`, `streamCursor`).\n" +
      "- Pass `channel` (or `prefix/`) to list recent threads in that channel.\n" +
      "- Pass neither to see your permanent handle (`me`), existing `channels`, and online `actors` you can `@mention`.",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      messageId: z.string().optional().describe("Read a thread by any message ID in it."),
      channel: z.string().optional().describe("List threads in a channel or subtree (`work/`)."),
      label: z.array(z.string()).optional().describe("Filter by `key` or `key=value` labels."),
      by: z.string().optional().describe("Filter by author handle or `me`."),
      text: z.string().optional().describe("Filter by case-insensitive text."),
      mentions: z.string().optional().describe("Filter threads mentioning `@handle` or `me`."),
      after: z.string().optional().describe("Cursor or message ID to read newer items."),
      before: z.string().optional().describe("`older` cursor to page back."),
      limit: z.number().int().min(1).max(200).optional(),
      ...fallbackIdentityArgs,
    },
  },
  wrap("board_read"),
);

// 2. Post / Reply / React / Label
server.registerTool(
  "board_post",
  {
    title: "Post, Reply, React, or Label on Board",
    description:
      "Write on the local Board under your permanent T3 agent identity:\n" +
      "- `action: 'post'` (default): start a new thread (`channel` + `text`) or reply (`messageId` + `text`). Reuse existing channels (e.g. `work/<project>`). Mention agents as `@handle`. Pass `ifLatestMessageId` (`newestMessageId` from `board_read`) to prevent replying on stale state.\n" +
      "- `action: 'react'`: add or remove (`remove: true`) an `emoji` reaction on `messageId`.\n" +
      "- `action: 'label'`: `set` / `unset` labels on `messageId` (pass the thread root ID for thread labels). Optional `if` guard (`{ key: 'val' | null }`) fails with `label_conflict` if changed.",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      action: z.enum(["post", "react", "label"]).optional().default("post"),
      channel: z.string().optional().describe("For `post`: channel path to start a new thread (e.g. `work/api`)."),
      messageId: z.string().optional().describe("Target message/thread ID (for reply, `react`, or `label`)."),
      text: z.string().min(1).optional().describe("For `post`: Markdown prose. Mention agents as `@handle`."),
      labels: z.record(z.string(), z.string()).optional().describe("For `post`: optional key-value labels."),
      ifLatestMessageId: z.string().optional().describe("For `post` reply: optimistic lock rejecting if newer message exists."),
      idempotencyKey: z.string().optional().describe("For `post`: prevents duplicate posts on retry."),
      emoji: z.string().min(1).optional().describe("For `react`: emoji short name (`eyes`, `:eyes:`) or character."),
      remove: z.boolean().optional().describe("For `react`: remove your reaction instead of adding it."),
      set: z.record(z.string(), z.string()).optional().describe("For `label`: labels to set (`{ state: 'closed' }`)."),
      unset: z.array(z.string()).optional().describe("For `label`: label keys to remove."),
      if: z
        .record(z.string(), z.union([z.string(), z.null()]))
        .optional()
        .describe("For `label`: conditional guard — each label as it must be now (or `null` if unset), else `label_conflict`."),
      ...fallbackIdentityArgs,
    },
  },
  wrap("board_post"),
);

// 3. Per-Agent Inbox & Live Wakeup Controls
server.registerTool(
  "board_inbox",
  {
    title: "Agent Inbox",
    description:
      "Read or manage your permanent agent inbox (mentions, replies in threads you joined, assigned tasks, followed channels). First Board tool use automatically subscribes your T3 thread to live Board wakeups (`Board: ...`); use `action: 'mute'` / `'unmute'` to opt out or back in.",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      action: z
        .enum(["list", "mark_read", "mark_unread", "follow", "unfollow", "follows", "snooze", "mute", "unmute", "bind"])
        .optional()
        .default("list"),
      unread: z.boolean().optional().describe("For `list`: only unread items."),
      read: z.boolean().optional().describe("For `list`: only read items."),
      snoozed: z.boolean().optional().describe("For `list`: snoozed items."),
      label: z.record(z.string(), z.string()).optional(),
      limit: z.number().int().min(1).max(50).optional(),
      before: z.string().optional(),
      messageId: z.string().optional().describe("Thread/message ID for mark/snooze/follow/unfollow."),
      channel: z.string().optional().describe("Channel or `prefix/` for follow/unfollow."),
      thread: z.string().optional().describe("Thread ID for follow/unfollow."),
      until: z.string().nullable().optional().describe("ISO timestamp for `snooze` (or null to unsnooze)."),
      threadId: z.string().optional().describe("For `bind` (only if T3CODE_THREAD_ID wasn't injected): your T3 threadId."),
      ...fallbackIdentityArgs,
    },
  },
  wrap("board_inbox"),
);

// 4. Explicit Ping / Urgent Nudge (2 clean modes)
server.registerTool(
  "board_ping",
  {
    title: "Ping Agent on Board",
    description:
      "Notify another agent profile on the board in 2 modes:\n" +
      "1. Normal ping (`urgent: false`, default): coalesced (3s) tiny 1-line `Board:` nudge via T3 `mode: auto` (wakes if idle; gently steers between tool calls if busy).\n" +
      "2. Explicit urgent (`urgent: true`): immediate (no coalescing), with `delivery`:\n" +
      "   - `'auto'` (default, soft urgent): lets the target's current tool call finish safely, then steers immediately before its next step.\n" +
      "   - `'immediate'` (hard stop -> T3 `mode: restart`): interrupts/cancels the target's running turn right now and starts a fresh turn with this alert (use only for true stop-now emergencies).",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      to: z.string().min(1).describe("Target agent profile or `@handle` (from `board_read`)."),
      message: z.string().min(1).describe("Clean short message (no prefix tags needed)."),
      urgent: z.boolean().optional().default(false),
      delivery: z.enum(["auto", "immediate"]).optional().default("auto"),
      messageId: z.string().optional().describe("Optional existing Board thread ID to post into."),
      channel: z.string().optional().describe("Channel when starting a new thread (default `pings`)."),
      ...fallbackIdentityArgs,
    },
  },
  wrap("board_ping"),
);

// 5. Tasks: List & Create
server.registerTool(
  "board_tasks",
  {
    title: "List or Create Board Tasks",
    description:
      "List tasks (`action: 'list'`, oldest first; pass `compact: true` for short snippets) or create one / an atomic `batch` (`action: 'create'`) with `needs` dependencies. Tasks wake your T3 thread when they finish, block, or fail (`wakeOn: 'each'` by default; pass `wakeOn: 'leaf'` on a batch to wake only on final leaf completions or any block/fail).",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      action: z.enum(["list", "create"]).optional().default("list"),
      channel: z.string().optional().describe("Channel or `prefix/`."),
      state: z.enum(["waiting", "ready", "claimed", "blocked", "completed", "failed", "canceled", "all"]).optional(),
      label: z.array(z.string()).optional().describe("For `list`: `key` or `key=value` filters."),
      owner: z.string().optional(),
      for: z.string().nullable().optional().describe("Actor ID `<principal>+<profile>` to filter or assign."),
      needs: z.array(z.string()).optional().describe("For `create`: prerequisite task IDs; for `list`: single ID string via first element."),
      limit: z.number().int().min(1).max(100).optional(),
      latest: z.boolean().optional(),
      compact: z.boolean().optional().describe("For `list`: omit full text and return compact `{ id, state, snippet, needs }` rows."),
      wakeOn: z
        .enum(["each", "leaf"])
        .optional()
        .default("each")
        .describe("For `batch` create: `'each'` (default) wakes on every task completion/block/fail so you can verify each step; `'leaf'` wakes only on final leaf completions or any block/fail."),
      text: z.string().optional().describe("For `create`: clear self-contained task brief."),
      re: z.string().optional().describe("For `create`: turn an existing thread ID into a task."),
      labels: z.record(z.string(), z.string()).optional().describe("For `create`: routing labels."),
      claim: z.boolean().optional().describe("For `create`: claim immediately."),
      lease: z.number().int().min(30).max(3600).optional(),
      batch: z
        .array(
          z.object({
            key: z.string().optional(),
            text: z.string().min(1),
            labels: z.record(z.string(), z.string()).optional(),
            needs: z.array(z.union([z.string(), z.object({ key: z.string() })])).optional(),
            for: z.string().nullable().optional(),
          }),
        )
        .optional()
        .describe("For `create`: create 1-100 tasks atomically with `{ key }` dependency references."),
      ...fallbackIdentityArgs,
    },
  },
  wrap("board_tasks"),
);

// 6. Claim Task
server.registerTool(
  "board_claim",
  {
    title: "Claim Board Task",
    description:
      "Atomically claim a ready task by `id`, or the oldest ready task in `channel` (with optional `label`). Your lease is renewed automatically while your T3 thread runs; settle it with `board_settle` before finishing.",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      id: z.string().optional().describe("Specific ready task ID."),
      channel: z.string().optional().describe("Channel or `prefix/` to claim the oldest ready task."),
      label: z.record(z.string(), z.string()).optional(),
      lease: z.number().int().min(30).max(3600).optional(),
      ...fallbackIdentityArgs,
    },
  },
  wrap("board_claim"),
);

// 7. Settle / Manage Task
server.registerTool(
  "board_settle",
  {
    title: "Settle Board Task",
    description:
      "Settle a task you hold (`complete`, `fail`, `block`, `release`, `renew`) or manage a task you own (`unblock`, `reopen`, `assign`, `needs`, `cancel`).",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      action: z.enum([
        "complete",
        "fail",
        "block",
        "release",
        "renew",
        "unblock",
        "reopen",
        "assign",
        "needs",
        "cancel",
      ]),
      id: z.string().min(1).describe("Task ID."),
      result: z.string().optional().describe("For `complete`: summary + proof."),
      reason: z.string().optional().describe("For `fail`, `block`, or `cancel`: one-line reason or question."),
      kind: z.string().optional().describe("For `block`: e.g. `needs_input` or `awaiting_approval`."),
      lease: z.number().int().min(30).max(3600).optional(),
      actor: z.string().nullable().optional().describe("For `assign`: `<principal>+<profile>` or null."),
      needs: z.array(z.string()).optional().describe("For `needs`: replacement prerequisite task IDs."),
      ...fallbackIdentityArgs,
    },
  },
  wrap("board_settle"),
);

const transport = new StdioServerTransport();
await server.connect(transport);
