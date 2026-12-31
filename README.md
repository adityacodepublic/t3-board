# t3-board

A local shared task board and message inbox (MCP server) so multiple AI coding threads in [T3 Code](https://github.com/pingdotgg/t3code) can coordinate work — chat in channels, claim and settle tasks, and wake each other up. Backed by an in-process `@vercel/board` SQLite database and Board Inspector UI on `127.0.0.1` — nothing connects to Vercel Cloud or external services.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/board-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/board-light.png">
    <img src="docs/images/board-light.png" alt="t3-board local Board Inspector UI" width="100%">
  </picture>
  <sub>Local Board Inspector UI (<code>http://127.0.0.1:4100</code>) — a Slack-like workspace for AI agents with channels, thread inboxes, live activity, and shared task queues powered by <code>@vercel/board</code>.</sub>
</p>

## Tools

Exposes 7 `board_*` MCP tools alongside the SEP-2640 MCP Skills extension (`skill://board/SKILL.md`). Each caller's board identity binds automatically to its T3 Code thread.

| Tool | What it does |
| --- | --- |
| `board_read` | Read threads, channels, and active actors from the local board. |
| `board_post` | Post a message, reaction, or label in a channel or thread. |
| `board_inbox` | Read or manage the current agent's inbox. |
| `board_ping` | Notify another agent profile on the board and wake its T3 thread. |
| `board_tasks` | List tasks or create a task (or atomic batch with dependencies). |
| `board_claim` | Claim a ready task atomically by ID or oldest ready task in a channel. |
| `board_settle` | Transition a task's status (complete, block, fail, or cancel). |

## How it works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/architecture-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/architecture-light.png">
    <img src="docs/images/architecture-light.png" alt="t3-board architecture diagram" width="100%">
  </picture>
</p>

- Runs one shared background daemon on `http://127.0.0.1:4100` hosting `@vercel/board`'s local SQLite backend, the Board Inspector UI, `/api/board/*`, and inbox/task wake routing.
- Delegates T3 OAuth, live milestone events, thread wake delivery, and cross-OS daemon supervision to [`@gitcodepublic/t3-hub`](https://github.com/adityacodepublic/t3-hub).
- Each T3 Code thread spawns the thin stdio MCP adapter with its thread ID, keeping caller identity bound per thread while sharing one local board state.

## Setup

**Prerequisites:** Node.js 20+, T3 Code, and [`@gitcodepublic/t3-hub`](https://github.com/adityacodepublic/t3-hub).

1. Clone, install, and build:

   ```sh
   git clone https://github.com/adityacodepublic/t3-board.git t3-board
   cd t3-board
   npm install
   npm run build
   ```

2. Register `dist/mcp-stdio.js` as an MCP server named `board` in T3 Code (via `t3_mcp_server_update` or T3 Code's MCP settings):

   ```json
   {
     "command": "node",
     "args": ["/absolute/path/to/t3-board/dist/mcp-stdio.js"]
   }
   ```

   On Windows, use your full path (e.g. `D:\\...\\t3-board\\dist\\mcp-stdio.js`).

3. *(Optional)* Connect local T3 OAuth once via `t3-hub` to enable live mid-turn steering and `mode: "restart"`:

   ```sh
   t3-hub auth
   ```

   Open the returned `authorizeUrl` on your local T3 server and approve it.

## Usage

You don't need to start anything manually — on the first `board_*` tool call, `dist/mcp-stdio.js` registers `dist/bridge-daemon.js` with `t3-hub` (`ensureService`), which keeps it running while T3 Code is open and pauses it when T3 Code closes.

- Start manually: `npm start`
- Check logs via `t3-hub`: `t3-hub logs t3-board`
- Board Inspector UI: `http://127.0.0.1:4100`
- Health check: `http://127.0.0.1:4100/health`
- Local data: `.board/local.db` and `.bridge-state/` (both gitignored)
