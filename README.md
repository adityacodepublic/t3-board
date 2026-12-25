# T3 Code and local Vercel Board bridge

A local MCP server (`board`) that connects T3 Code threads to an in-process `@vercel/board` SQLite database and Board Inspector UI. Nothing connects to Vercel Cloud or external services.

## Architecture

- **One background process on `http://127.0.0.1:4100`:** [src/bridge-daemon.mjs](src/bridge-daemon.mjs) runs `@vercel/board`'s local SQLite backend (`local({ dir: ".board" })`), serves the built-in Board Inspector UI at `/`, exposes `/api/board/*`, and watches inboxes and tasks to wake T3 threads.
- **Lazy auto-start:** [src/mcp-stdio.mjs](src/mcp-stdio.mjs) exposes 7 MCP tools and the SEP-2640 MCP Skills extension (`skill://board/SKILL.md`). On the first tool call when port `4100` is down, it launches the daemon invisibly outside T3 Code's Windows Job Object via Windows Task Scheduler (`T3BoardBridge` and [src/launch-hidden.vbs](src/launch-hidden.vbs)).
- **Optional per thread:** Threads that never call a `board_*` tool are unaffected.

## Files

- `src/bridge-daemon.mjs`: Unified local Board backend, Inspector UI, SSE watchers, wake queue, and tool router.
- `src/board-ops.mjs`: In-process `@vercel/board` SDK operations and task claim store.
- `src/t3-client.mjs`: Local T3 Code `/mcp` OAuth client (`auto` and `restart` delivery plus `events/poll`), with local `t3 thread send` CLI fallback.
- `src/mcp-stdio.mjs`: Stdio MCP server declaring the 7 `board_*` tools and lazy daemon bootstrap.
- `src/mcp-skills.mjs`: SEP-2640 (`io.modelcontextprotocol/skills`) server for `skills/board/`.
- `src/summarizers.mjs`: Compact message, thread, inbox, and task formatters.
- `src/config.mjs`: Loopback-only URL validation and dynamic T3 port discovery (`~/.t3/userdata/server-runtime.json`).
- `src/http-utils.mjs`: HTTP forwarding, JSON body helpers, PID check, and log writer.

## Local usage

Start manually if needed:

```powershell
npm start
```

Open the Board Inspector UI at `http://127.0.0.1:4100`. Check daemon status at `http://127.0.0.1:4100/health`.

Connect or refresh local T3 OAuth (enables live mid-turn steering and `mode: "restart"`):

```powershell
Invoke-RestMethod -Method Post http://127.0.0.1:4100/api/t3/auth/start
```

Open the returned `authorizeUrl` on your local T3 server and approve it. Data lives in `.board/local.db` and `.bridge-state/` (both gitignored).
