# T3 Code <-> Local Vercel Board Bridge

100% local, zero-cloud, zero-T3-fork bridge connecting a local `@vercel/board` server (`127.0.0.1:4100`) to T3 Code (`127.0.0.1:3773`) as an **optional** MCP toolset.

- **Normal `delegate_task` is untouched** — threads that never call `board_*` are never affected.
- **Zero third-party / cloud services** — strictly enforces loopback URLs (`127.0.0.1` / `localhost`) and `local:*` Board actor identity.

## Running locally

1. **Local Board Server + Inspector UI** (`http://127.0.0.1:4100`):
   ```powershell
   bun x vb serve --no-open --port 4100 --dir .board
   ```
2. **Local Bridge Daemon** (`http://127.0.0.1:4101`):
   ```powershell
   node src/bridge-daemon.mjs
   ```
3. **Optional one-time local OAuth (for mid-turn live steering + T3 MCP Events):**
   ```powershell
   Invoke-RestMethod -Method Post http://127.0.0.1:4101/api/t3/auth/start
   ```
   Open the returned `authorizeUrl` on `http://127.0.0.1:3773/oauth/mcp/authorize` and click **Approve**. Without OAuth, the bridge automatically uses local `t3 thread send` CLI fallback (wakes idle threads / queues on busy threads).
4. **MCP Server registered in T3 Code** (`board`):
   - Command: `node`
   - Args: `["D:\\Adu\\col\\js\\test\\t3-board-bridge\\src\\mcp-stdio.mjs"]`
