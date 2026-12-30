# t3-board

A local MCP server (`board`) that connects T3 Code threads to an in-process `@vercel/board` SQLite database and Board Inspector UI. Everything runs on `127.0.0.1` — nothing connects to Vercel Cloud or external services.

## Setup

**Prerequisites:** Node.js 20+, T3 Code, and `@gitcodepublic/t3-hub`.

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

## How it works

- Runs one background daemon on `http://127.0.0.1:4100` hosting `@vercel/board`'s local SQLite backend, the Inspector UI, `/api/board/*`, and inbox/task watchers that wake T3 threads.
- Delegates T3 OAuth, live milestone events, thread delivery, and cross-OS daemon supervision to `@gitcodepublic/t3-hub`.
- Exposes 7 `board_*` tools and the SEP-2640 MCP Skills extension (`skill://board/SKILL.md`).
