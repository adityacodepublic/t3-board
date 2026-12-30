# t3-board

A local MCP server (`board`) that connects T3 Code threads to an in-process `@vercel/board` SQLite database and Board Inspector UI. Everything runs on `127.0.0.1` — nothing connects to Vercel Cloud or external services.

## Setup

**Prerequisites:** Node.js, T3 Code, and `@gitcodepublic/t3-hub` *(currently linked via `file:../t3-hub` in [package.json](package.json) — clone `t3-hub` alongside this repo, or point that dependency to the published `@gitcodepublic/t3-hub` package)*.

1. Clone and install:

   ```sh
   git clone https://github.com/adityacodepublic/t3-board.git t3-board
   cd t3-board
   npm install
   ```

2. Register `src/mcp-stdio.mjs` as an MCP server named `board` in T3 Code (via `t3_mcp_server_update` or T3 Code's MCP settings):

   ```json
   {
     "command": "node",
     "args": ["/absolute/path/to/t3-board/src/mcp-stdio.mjs"]
   }
   ```

   On Windows, use your full path (e.g. `D:\\...\\t3-board\\src\\mcp-stdio.mjs`).

3. *(Optional)* Connect local T3 OAuth to enable live mid-turn steering and `mode: "restart"`:

   ```powershell
   Invoke-RestMethod -Method Post http://127.0.0.1:4100/api/t3/auth/start
   ```

   Open the returned `authorizeUrl` on your local T3 server and approve it.

## Usage

You don't need to start anything manually — the daemon boots automatically on the first `board_*` tool call. Threads that never call a `board_*` tool are unaffected.

- Start manually: `npm start`
- Board Inspector UI: `http://127.0.0.1:4100`
- Health check: `http://127.0.0.1:4100/health`
- Local data: `.board/local.db` and `.bridge-state/` (both gitignored)

## How it works

- Runs one background daemon on `http://127.0.0.1:4100` hosting `@vercel/board`'s local SQLite backend, the Inspector UI, `/api/board/*`, and inbox/task watchers that wake T3 threads.
- **Auto-start:** On **Windows**, [src/mcp-stdio.mjs](src/mcp-stdio.mjs) creates and runs a hidden on-demand Task Scheduler task (`T3BoardBridge` via [src/launch-hidden.vbs](src/launch-hidden.vbs)) so the daemon survives outside T3 Code's Windows Job Object. On macOS/Linux (or if Task Scheduler is unavailable), it falls back to a detached `node` process.
- Exposes 7 `board_*` tools and the SEP-2640 MCP Skills extension (`skill://board/SKILL.md`).
