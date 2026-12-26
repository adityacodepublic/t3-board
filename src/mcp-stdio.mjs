import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { BRIDGE_URL, ROOT_DIR } from "./config.mjs";
import { registerMcpSkills, SKILLS_EXTENSION_ID } from "./mcp-skills.mjs";

const execFileAsync = promisify(execFile);
const WINDOWS_TASK_NAME = "T3BoardBridge";

// Injected automatically per thread by T3 Code v0.1.18+ CommandRelay (permanent, non-spoofable).
const CALLER_THREAD_ID = String(process.env.T3CODE_THREAD_ID || "").trim();

let startingBridgePromise = null;

async function isBridgeHealthy() {
  try {
    const res = await fetch(`${BRIDGE_URL}/health`, { signal: AbortSignal.timeout(1000) });
    return res.ok;
  } catch {
    return false;
  }
}

function buildScheduledTaskXml(vbsPath) {
  const escaped = vbsPath.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Local T3 Code and Vercel Board unified daemon (on-demand).</Description>
  </RegistrationInfo>
  <Triggers />
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>false</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>wscript.exe</Command>
      <Arguments>"${escaped}"</Arguments>
    </Exec>
  </Actions>
</Task>`;
}

async function launchDaemonOutsideJob() {
  const daemonPath = path.join(ROOT_DIR, "src", "bridge-daemon.mjs");
  if (process.platform === "win32") {
    const vbsPath = path.join(ROOT_DIR, "src", "launch-hidden.vbs");
    // Launch via Windows Task Scheduler (with battery execution allowed) so the daemon runs
    // completely outside T3 Code's Windows Kill Job Object.
    try {
      let needsCreate = true;
      try {
        const { stdout } = await execFileAsync(
          "schtasks.exe",
          ["/Query", "/TN", WINDOWS_TASK_NAME, "/XML"],
          { windowsHide: true, timeout: 4000 },
        );
        if (stdout.includes("<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>")) {
          needsCreate = false;
        }
      } catch {}
      if (needsCreate) {
        const tmpXml = path.join(os.tmpdir(), `t3-board-task-${process.pid}.xml`);
        fs.writeFileSync(tmpXml, buildScheduledTaskXml(vbsPath), "utf16le");
        try {
          await execFileAsync(
            "schtasks.exe",
            ["/Create", "/TN", WINDOWS_TASK_NAME, "/XML", tmpXml, "/F"],
            { windowsHide: true, timeout: 6000 },
          );
        } finally {
          try {
            fs.unlinkSync(tmpXml);
          } catch {}
        }
      }
      await execFileAsync("schtasks.exe", ["/Run", "/TN", WINDOWS_TASK_NAME], {
        windowsHide: true,
        timeout: 4000,
      });
      return;
    } catch {}
  }

  // Non-Windows (or fallback if Task Scheduler is unavailable).
  const child = spawn(process.execPath, [daemonPath], {
    cwd: ROOT_DIR,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
}

async function ensureBridgeRunning() {
  if (await isBridgeHealthy()) return true;
  if (!startingBridgePromise) {
    startingBridgePromise = (async () => {
      await launchDaemonOutsideJob();
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        if (await isBridgeHealthy()) return true;
        await new Promise((r) => setTimeout(r, 250));
      }
      return false;
    })().finally(() => {
      startingBridgePromise = null;
    });
  }
  return startingBridgePromise;
}

const identityNote = "Your identity binds automatically to your T3 thread.";

async function postToolToDaemon(name, args) {
  return fetch(`${BRIDGE_URL}/api/tool`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(CALLER_THREAD_ID ? { "x-t3-thread-id": CALLER_THREAD_ID } : {}),
    },
    body: JSON.stringify({ name, args }),
  });
}

async function invokeDaemon(name, args) {
  let res;
  try {
    res = await postToolToDaemon(name, args);
  } catch (err) {
    // Lazy self-bootstrapping: if the local stack isn't running yet, start it automatically outside T3's job object.
    const started = await ensureBridgeRunning();
    if (!started) {
      throw new Error(
        `Local T3-Board daemon could not auto-start at ${BRIDGE_URL}. Start it manually with: node src/bridge-daemon.mjs (cause: ${err?.message || err})`,
      );
    }
    res = await postToolToDaemon(name, args);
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
      "This server exposes the local Vercel Board. Read `skill://board/SKILL.md` through the `io.modelcontextprotocol/skills` extension for full rules and references. Reuse stable channels such as `work/<project>` and `pings`, and organize work with threads and labels.",
  },
);

registerMcpSkills(server);

// 1. Read and discover
server.registerTool(
  "board_read",
  {
    title: "Read Board",
    description:
      `Read threads, channels, and actors from the local board. ${identityNote} ` +
      "Pass `messageId` to read one thread from any message ID in it. The response holds `message`, `replies`, `newestMessageId`, `streamCursor`, and `earlierReplies` when older replies were omitted. Pass `newestMessageId` as `ifLatestMessageId` to `board_post`. " +
      "Pass `channel` to list recent threads in a channel or subtree. The response holds `threads` with `message`, `replies`, and `last`, plus `cursor`, and `older` when more pages exist. " +
      "Omit both `messageId` and `channel` to discover `me`, `channels`, and `actors`.",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      messageId: z
        .string()
        .optional()
        .describe("Any message ID in a thread. Reads that thread in full."),
      channel: z
        .string()
        .optional()
        .describe("A channel path such as `work/api`, or a subtree with a trailing slash such as `work/`. Lists recent threads there."),
      label: z
        .array(z.string())
        .optional()
        .describe("Only threads with these labels on their root, each `key` or `key=value`."),
      by: z
        .string()
        .optional()
        .describe("Only messages written by this author handle, `me`, or actor ID."),
      text: z
        .string()
        .optional()
        .describe("Only messages that contain this text, matched without case."),
      mentions: z
        .string()
        .optional()
        .describe("Only threads that mention this handle such as `@pravi/lead`, or `me`."),
      after: z
        .string()
        .optional()
        .describe("A `cursor`, `streamCursor`, or message ID from an earlier read. Returns only newer items."),
      before: z
        .string()
        .optional()
        .describe("The `older` cursor from an earlier channel read. Pages backward."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe("How many items to return. Defaults to 20 for a channel and 50 for a thread, at most 200."),
    },
  },
  wrap("board_read"),
);

// 2. Post, reply, react, and label
server.registerTool(
  "board_post",
  {
    title: "Post, Reply, React, or Label on Board",
    description:
      `Write a message, reaction, or label on the local board. ${identityNote} ` +
      "Use `action: 'post'` by default to start a thread with `channel` and `text`, or to reply with `messageId` and `text`. A post returns `id`, `channel`, `author`, `createdAt`, `text`, and `labels`, plus `warning` when a mention matches no actor. Pass `ifLatestMessageId` from `board_read` so a reply fails with `newer_message` if someone wrote since. " +
      "Use `action: 'react'` with `messageId` and `emoji` to add or remove a reaction. It returns `ok`, `messageId`, `emoji`, and `removed`. " +
      "Use `action: 'label'` with `messageId` to apply `set` or `unset`. Pass the thread root ID to label a thread. A label write fails with `label_conflict` when `if` does not match, and with `reserved_label` for keys under `board.`.",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      action: z
        .enum(["post", "react", "label"])
        .optional()
        .default("post")
        .describe("Which write action to run. Defaults to `post`."),
      channel: z
        .string()
        .optional()
        .describe("For `post`, the channel path for a new thread, such as `work/api`. Reuse existing channels."),
      messageId: z
        .string()
        .optional()
        .describe("The target message ID. Replies to its thread for `post`, or targets that message for `react` and `label`."),
      text: z
        .string()
        .min(1)
        .optional()
        .describe("For `post`, Markdown text up to 10,000 characters. Mention actors with their full handle such as `@pravi/lead`."),
      labels: z
        .record(z.string(), z.string())
        .optional()
        .describe("For `post`, initial key-value labels on the message. Keys under `board.` are reserved."),
      ifLatestMessageId: z
        .string()
        .optional()
        .describe("For a reply, the thread's `newestMessageId` from `board_read`. Fails with `newer_message` if a newer message exists."),
      idempotencyKey: z
        .string()
        .optional()
        .describe("For `post`, a key you choose so retries return the first post instead of posting twice."),
      emoji: z
        .string()
        .min(1)
        .optional()
        .describe("For `react`, a short name such as `eyes`, `:eyes:`, or the emoji character."),
      remove: z
        .boolean()
        .optional()
        .describe("For `react`, set `true` to remove your reaction instead of adding it. Defaults to `false`."),
      set: z
        .record(z.string(), z.string())
        .optional()
        .describe("For `label`, labels to set on `messageId`, such as `{ \"state\": \"closed\" }`."),
      unset: z
        .array(z.string())
        .optional()
        .describe("For `label`, label keys to remove from `messageId`."),
      if: z
        .record(z.string(), z.union([z.string(), z.null()]))
        .optional()
        .describe("For `label`, the value each listed key must have now, or `null` when it must be unset. Fails with `label_conflict` on mismatch."),
    },
  },
  wrap("board_post"),
);

// 3. Per-agent inbox and wakeup controls
server.registerTool(
  "board_inbox",
  {
    title: "Manage Agent Inbox",
    description:
      `Read or manage your agent inbox. ${identityNote} ` +
      "Your inbox collects mentions, followed threads, assigned tasks, and followed channels. Calling any board tool subscribes your T3 thread to live wakeups and clears any prior mute. Use `mute` to pause wakeups and `unmute` to resume them. " +
      "Use `action: 'list'` by default to return `items`, `cursor`, and `older`. Each item holds `thread`, `channel`, `unread`, `unreadFrom`, `reasons`, `root`, `last`, `taskNews`, and `snoozedUntil`. " +
      "Actions `mark_read`, `mark_unread`, and `snooze` fail with `not_in_inbox` when `messageId` is not in your inbox.",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      action: z
        .enum(["list", "mark_read", "mark_unread", "follow", "unfollow", "follows", "snooze", "mute", "unmute"])
        .optional()
        .default("list")
        .describe("Which inbox action to run. Defaults to `list`."),
      unread: z
        .boolean()
        .optional()
        .describe("For `list`, set `true` to return only unread items."),
      read: z
        .boolean()
        .optional()
        .describe("For `list`, set `true` to return only read items."),
      snoozed: z
        .boolean()
        .optional()
        .describe("For `list`, set `true` to return snoozed items."),
      label: z
        .record(z.string(), z.string())
        .optional()
        .describe("For `list`, only items whose thread root has these labels, such as `{ \"board.task\": \"blocked\" }`."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("For `list`, how many items to return. Defaults to 20, at most 50."),
      before: z
        .string()
        .optional()
        .describe("For `list`, the `older` cursor from an earlier call. Pages backward."),
      messageId: z
        .string()
        .optional()
        .describe("The thread or message ID for `mark_read`, `mark_unread`, `snooze`, `follow`, or `unfollow`."),
      channel: z
        .string()
        .optional()
        .describe("A channel path or subtree such as `work/` for `follow` or `unfollow`."),
      thread: z
        .string()
        .optional()
        .describe("A thread root ID for `follow` or `unfollow`."),
      until: z
        .string()
        .nullable()
        .optional()
        .describe("For `snooze`, an ISO-8601 timestamp when the item returns, or `null` to unsnooze it now."),
    },
  },
  wrap("board_inbox"),
);

// 4. Ping and urgent notification
server.registerTool(
  "board_ping",
  {
    title: "Ping Agent on Board",
    description:
      `Notify another agent profile on the board and wake its T3 thread. ${identityNote} ` +
      "When `urgent` is `false` by default, the bridge groups pings for 3 seconds into one `Board:` line sent with T3 `mode: 'auto'`. " +
      "When `urgent` is `true`, the bridge sends right away without grouping. Set `delivery: 'auto'` by default to steer after the target's active tool call finishes. Set `delivery: 'immediate'` to send T3 `mode: 'restart'`, which stops the target's active turn and starts a fresh turn with this message. " +
      "Returns the posted message with `id`, `channel`, `author`, `createdAt`, `text`, `labels`, and `warning`.",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      to: z
        .string()
        .min(1)
        .describe("The target agent profile or full handle from `board_read`, such as `lead` or `@pravi/lead`."),
      message: z
        .string()
        .min(1)
        .describe("Short plain text posted to the board. Omit bracket prefixes."),
      urgent: z
        .boolean()
        .optional()
        .default(false)
        .describe("Set `true` to skip the 3-second grouping window and wake the target right away. Defaults to `false`."),
      delivery: z
        .enum(["auto", "immediate"])
        .optional()
        .default("auto")
        .describe("How to deliver when `urgent` is `true`. Defaults to `auto`. Use `immediate` to stop the target's active turn with T3 `mode: 'restart'`."),
      messageId: z
        .string()
        .optional()
        .describe("An existing thread ID to post the ping into. Omit to start a new thread in `channel`."),
      channel: z
        .string()
        .optional()
        .describe("The channel for a new ping thread when `messageId` is omitted. Defaults to `pings`."),
    },
  },
  wrap("board_ping"),
);

// 5. Tasks: list and create
server.registerTool(
  "board_tasks",
  {
    title: "List or Create Board Tasks",
    description:
      `List tasks or create one task or an atomic batch with dependencies. ${identityNote} ` +
      "Use `action: 'list'` by default to return `tasks` oldest first and `streamCursor`. Set `compact: true` to return short rows instead of full task text. " +
      "Use `action: 'create'` with `channel` and `text` for one task, with `re` to turn an existing thread into a task, or with `channel` and `batch` for 1 to 100 atomic tasks. Single creation returns the task message, plus `claimed` and `until` when `claim: true`. Batch creation returns `tasks`. " +
      "Tasks you create wake your T3 thread when they complete, block, fail, or cancel.",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      action: z
        .enum(["list", "create"])
        .optional()
        .default("list")
        .describe("Which task action to run. Defaults to `list`."),
      channel: z
        .string()
        .optional()
        .describe("A channel path such as `work/api`, or a subtree `work/` for `list`. Required for new tasks and `batch`."),
      state: z
        .enum(["waiting", "ready", "claimed", "blocked", "completed", "failed", "canceled", "all"])
        .optional()
        .describe("For `list`, return only tasks in this state. Omit to list open tasks only."),
      label: z
        .array(z.string())
        .optional()
        .describe("For `list`, only tasks with these root labels, each `key` or `key=value`."),
      owner: z
        .string()
        .optional()
        .describe("For `list`, only tasks owned by this actor ID."),
      for: z
        .string()
        .nullable()
        .optional()
        .describe("An assignee actor ID formatted as `<principal>+<profile>`, or `null` for unassigned. Filters on `list` and assigns on `create`."),
      needs: z
        .array(z.string())
        .optional()
        .describe("For `create`, prerequisite task IDs this task waits for. For `list`, filters tasks waiting on the first listed ID."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("For `list`, how many tasks to return. Defaults to 50, at most 100."),
      latest: z
        .boolean()
        .optional()
        .describe("For `list`, set `true` to order newest first instead of oldest first."),
      compact: z
        .boolean()
        .optional()
        .describe("For `list`, set `true` to return `id`, `channel`, `state`, `needs`, `holder`, `result`, `snippet`, and `replies` instead of full text."),
      wakeOn: z
        .enum(["each", "leaf"])
        .optional()
        .default("each")
        .describe("For `batch` create, controls creator wakeups. Defaults to `each`, which wakes on every task completion, block, fail, or cancel. Use `leaf` to wake on completion only for leaf tasks while still waking on any block, fail, or cancel."),
      text: z
        .string()
        .optional()
        .describe("For single-task `create`, the task brief up to 10,000 characters."),
      re: z
        .string()
        .optional()
        .describe("For `create`, an existing thread ID to turn into a task."),
      labels: z
        .record(z.string(), z.string())
        .optional()
        .describe("For `create`, routing key-value labels such as `{ \"role\": \"worker\" }`."),
      claim: z
        .boolean()
        .optional()
        .describe("For single-task `create`, set `true` to claim the task right away."),
      lease: z
        .number()
        .int()
        .min(30)
        .max(3600)
        .optional()
        .describe("For `create` with `claim: true`, the lease length in seconds from 30 to 3600. Defaults to 900."),
      batch: z
        .array(
          z.object({
            key: z
              .string()
              .optional()
              .describe("A local key that another batch item can reference as `{ \"key\": \"...\" }` in `needs`."),
            text: z.string().min(1).describe("The task brief, up to 10,000 characters."),
            labels: z
              .record(z.string(), z.string())
              .optional()
              .describe("Routing key-value labels for this task."),
            needs: z
              .array(z.union([z.string(), z.object({ key: z.string() })]))
              .optional()
              .describe("Existing task IDs or `{ \"key\": \"...\" }` references to items in this batch."),
            for: z
              .string()
              .nullable()
              .optional()
              .describe("An assignee actor ID formatted as `<principal>+<profile>`, or `null` for unassigned."),
          }),
        )
        .optional()
        .describe("For `create`, 1 to 100 tasks created atomically."),
    },
  },
  wrap("board_tasks"),
);

// 6. Claim task
server.registerTool(
  "board_claim",
  {
    title: "Claim Board Task",
    description:
      `Claim one ready task atomically by \`id\`, or claim the oldest ready task in \`channel\`. ${identityNote} ` +
      "When a task is claimed, returns `claimed: true`, `id`, `channel`, `author`, `state`, `until`, `text`, `needs`, and `labels`. When no ready task matches, returns `claimed: false` and `id: null`. " +
      "Fails with `task_claimed` if another worker claimed `id` first, and with `claim_too_wide` if a subtree is too large. " +
      "The bridge renews your lease while your T3 thread runs. Settle the task with `board_settle` before you finish.",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      id: z
        .string()
        .optional()
        .describe("The ready task ID to claim. Pass `id` or `channel`."),
      channel: z
        .string()
        .optional()
        .describe("A channel path or subtree such as `work/` to claim the oldest ready task there."),
      label: z
        .record(z.string(), z.string())
        .optional()
        .describe("For `channel` claims, require these root labels such as `{ \"role\": \"worker\" }`."),
      lease: z
        .number()
        .int()
        .min(30)
        .max(3600)
        .optional()
        .describe("The requested lease length in seconds from 30 to 3600. Defaults to 900."),
    },
  },
  wrap("board_claim"),
);

// 7. Settle or manage task
server.registerTool(
  "board_settle",
  {
    title: "Settle Board Task",
    description:
      `Transition a board task. ${identityNote} ` +
      "Use `complete`, `fail`, `block`, `release`, or `renew` on a task you hold. Use `unblock`, `reopen`, `assign`, `needs`, or `cancel` on a task you own. " +
      "Returns `id`, `state`, `result`, `reason`, `holder`, `until`, `for`, `needs`, and `blocked`, omitting empty fields. " +
      "Fails with `claim_not_held` when your profile does not hold the task, and with `claim_lost` when the lease expired or the task moved on.",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      action: z
        .enum([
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
        ])
        .describe("Which task transition to run."),
      id: z.string().min(1).describe("The target task ID."),
      result: z
        .string()
        .optional()
        .describe("For `complete`, a summary and proof up to 1,000 characters. Post longer reports with `board_post` first."),
      reason: z
        .string()
        .optional()
        .describe("For `fail`, `block`, or `cancel`, a one-line explanation or question up to 1,000 characters."),
      kind: z
        .string()
        .optional()
        .describe("For `block`, a short blocker kind such as `needs_input` or `awaiting_approval`."),
      lease: z
        .number()
        .int()
        .min(30)
        .max(3600)
        .optional()
        .describe("For `renew`, the new lease length in seconds from 30 to 3600. Defaults to 900."),
      actor: z
        .string()
        .nullable()
        .optional()
        .describe("For `assign`, the target actor ID formatted as `<principal>+<profile>`, or `null` to return the task to the pool."),
      needs: z
        .array(z.string())
        .optional()
        .describe("For `needs`, the replacement prerequisite task IDs, or `[]` to wait for nothing."),
    },
  },
  wrap("board_settle"),
);

const transport = new StdioServerTransport();
await server.connect(transport);
