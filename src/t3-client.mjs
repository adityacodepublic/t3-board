import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import http from "node:http";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  BRIDGE_URL,
  T3_CLI_PATH,
  T3_MCP_URL,
  assertLoopbackUrl,
  readJsonFile,
  writeJsonFile,
} from "./config.mjs";

const EXPIRING_SOON_MS = 3 * 24 * 60 * 60 * 1000; // 3 days

const execFileAsync = promisify(execFile);
const OAUTH_FILE = "t3-oauth.json";

function base64Url(buf) {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export class LocalT3Client {
  constructor() {
    this.mcpUrl = assertLoopbackUrl(T3_MCP_URL, "T3_MCP_URL");
    this.origin = new URL(this.mcpUrl).origin;
    this.auth = readJsonFile(OAUTH_FILE, null);
    this.client = null;
    this.connecting = null;
    this.pendingOAuth = null;
    this.eventListeners = new Set();
    this.eventAbort = null;
    this.eventStatus = "idle";
    this.lastEventCursor = null;
  }

  getStatus() {
    const hasToken = Boolean(this.auth?.accessToken);
    const expiresMs = this.auth?.expiresAt ? Date.parse(this.auth.expiresAt) : null;
    const remainingMs = Number.isFinite(expiresMs) ? expiresMs - Date.now() : null;
    const expired = remainingMs !== null && remainingMs <= 60_000;
    const expiringSoon =
      hasToken && !expired && remainingMs !== null && remainingMs <= EXPIRING_SOON_MS;
    const expiresInDays =
      remainingMs !== null ? Math.max(0, Math.round((remainingMs / 86_400_000) * 10) / 10) : null;

    let authStatus = "valid";
    let authWarning = null;
    if (!hasToken) {
      authStatus = "unauthenticated";
      authWarning = `Local T3 OAuth is not connected (running in cli-fallback without live mid-turn steering). Help the user log in locally by calling POST ${BRIDGE_URL}/api/t3/auth/start and opening the returned authorizeUrl in their browser.`;
    } else if (expired) {
      authStatus = "expired";
      authWarning = `Local T3 OAuth token expired on ${this.auth.expiresAt} (running in cli-fallback). Help the user re-authorize locally by calling POST ${BRIDGE_URL}/api/t3/auth/start and opening the returned authorizeUrl in their browser.`;
    } else if (expiringSoon) {
      authStatus = "expiring_soon";
      authWarning = `Local T3 OAuth token expires in ${expiresInDays} day(s) (${this.auth.expiresAt}). Remind the user to re-authorize soon via POST ${BRIDGE_URL}/api/t3/auth/start and opening the returned authorizeUrl.`;
    }

    return {
      mcpUrl: this.mcpUrl,
      mode: hasToken && !expired ? "mcp-auto-steer" : "cli-fallback",
      oauthConnected: hasToken && !expired,
      authStatus,
      oauthExpiresAt: this.auth?.expiresAt ?? null,
      expiresInDays,
      authWarning,
      eventStreamStatus: this.eventStatus,
      pendingOAuthUrl: this.pendingOAuth?.authorizeUrl ?? null,
    };
  }

  async startLocalOAuth() {
    if (this.pendingOAuth) {
      return {
        authorizeUrl: this.pendingOAuth.authorizeUrl,
        callbackUrl: this.pendingOAuth.callbackUrl,
        status: "pending",
      };
    }

    const metaRes = await fetch(`${this.origin}/.well-known/oauth-authorization-server`);
    if (!metaRes.ok) {
      throw new Error(
        `Could not fetch T3 OAuth metadata from ${this.origin}/.well-known/oauth-authorization-server (${metaRes.status})`,
      );
    }
    const meta = await metaRes.json();

    let resolveCode;
    let rejectCode;
    const codePromise = new Promise((resolve, reject) => {
      resolveCode = resolve;
      rejectCode = reject;
    });

    const server = http.createServer((req, res) => {
      try {
        const u = new URL(req.url || "/", "http://127.0.0.1");
        if (u.pathname !== "/callback") {
          res.writeHead(404);
          res.end("Not found");
          return;
        }
        const code = u.searchParams.get("code");
        const state = u.searchParams.get("state");
        const error = u.searchParams.get("error");
        if (error) {
          res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
          res.end(`<h3>T3 Board Bridge OAuth failed: ${error}</h3>`);
          rejectCode(new Error(`OAuth error: ${error}`));
          return;
        }
        if (!code || state !== expectedState) {
          res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
          res.end("<h3>Invalid OAuth state or missing code.</h3>");
          rejectCode(new Error("Invalid OAuth callback state or missing code"));
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          "<h2>T3 Board Bridge connected locally!</h2><p>You can close this tab. Full live steering + MCP Events are now active.</p>",
        );
        resolveCode(code);
      } catch (err) {
        rejectCode(err);
      }
    });

    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    const callbackUrl = `http://127.0.0.1:${addr.port}/callback`;

    const regRes = await fetch(meta.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "T3 Local Board Bridge",
        redirect_uris: [callbackUrl],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    if (!regRes.ok) {
      server.close();
      throw new Error(`T3 OAuth client registration failed (${regRes.status}): ${await regRes.text()}`);
    }
    const reg = await regRes.json();

    const codeVerifier = base64Url(crypto.randomBytes(32));
    const codeChallenge = base64Url(crypto.createHash("sha256").update(codeVerifier).digest());
    const expectedState = base64Url(crypto.randomBytes(16));

    const authUrl = new URL(meta.authorization_endpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", reg.client_id);
    authUrl.searchParams.set("redirect_uri", callbackUrl);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", expectedState);
    authUrl.searchParams.set("resource", this.mcpUrl);
    authUrl.searchParams.set("scope", "orchestration:read orchestration:operate");

    const authorizeUrl = authUrl.toString();
    this.pendingOAuth = { authorizeUrl, callbackUrl, server };

    // Exchange code in the background when the user approves in their browser.
    const timeout = setTimeout(() => {
      rejectCode(new Error("OAuth approval timed out after 10 minutes"));
    }, 10 * 60_000);

    codePromise
      .then(async (code) => {
        clearTimeout(timeout);
        const body = new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: callbackUrl,
          client_id: reg.client_id,
          code_verifier: codeVerifier,
          resource: this.mcpUrl,
        });
        const tokRes = await fetch(meta.token_endpoint, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body,
        });
        if (!tokRes.ok) {
          throw new Error(`Token exchange failed (${tokRes.status}): ${await tokRes.text()}`);
        }
        const tok = await tokRes.json();
        const expiresAt = tok.expires_in
          ? new Date(Date.now() + Number(tok.expires_in) * 1000).toISOString()
          : null;
        this.auth = {
          accessToken: tok.access_token,
          tokenType: tok.token_type || "Bearer",
          scope: tok.scope || null,
          expiresAt,
          savedAt: new Date().toISOString(),
        };
        writeJsonFile(OAUTH_FILE, this.auth);
        await this.resetConnection();
        this.startEventStream();
        console.error("[t3-client] Local OAuth connected! Full mcp-auto-steer + events active.");
      })
      .catch((err) => {
        console.error("[t3-client] OAuth flow ended:", err?.message || err);
      })
      .finally(() => {
        clearTimeout(timeout);
        try {
          server.close();
        } catch {}
        this.pendingOAuth = null;
      });

    return { authorizeUrl, callbackUrl, status: "pending" };
  }

  async resetConnection() {
    if (this.client) {
      try {
        await this.client.close();
      } catch {}
      this.client = null;
    }
  }

  async ensureMcpClient() {
    if (!this.auth?.accessToken) return null;
    if (this.auth.expiresAt && Date.now() >= Date.parse(this.auth.expiresAt) - 60_000) {
      return null;
    }
    if (this.client) return this.client;
    if (this.connecting) return this.connecting;

    this.connecting = (async () => {
      const transport = new StreamableHTTPClientTransport(new URL(this.mcpUrl), {
        requestInit: {
          headers: {
            Authorization: `Bearer ${this.auth.accessToken}`,
          },
        },
      });
      const client = new Client(
        { name: "t3-board-bridge", version: "0.1.0" },
        { capabilities: {} },
      );
      await client.connect(transport);
      this.client = client;
      return client;
    })().finally(() => {
      this.connecting = null;
    });

    return this.connecting;
  }

  async callMcpTool(name, args) {
    const client = await this.ensureMcpClient();
    if (!client) return null;
    try {
      const result = await client.callTool({ name, arguments: args });
      if (result.isError) {
        const text =
          result.content?.map((c) => (c.type === "text" ? c.text : "")).join("\n") ||
          "T3 MCP tool error";
        throw new Error(text);
      }
      if (result.structuredContent !== undefined) return result.structuredContent;
      const text = result.content?.map((c) => (c.type === "text" ? c.text : "")).join("\n") || "";
      try {
        return JSON.parse(text);
      } catch {
        return { text };
      }
    } catch (err) {
      // If transport dropped, reset and retry once.
      if (String(err?.message || "").match(/401|invalid_token|unauthorized/i)) {
        await this.resetConnection();
        return null;
      }
      await this.resetConnection();
      throw err;
    }
  }

  async sendToThread({ threadId, message, mode = "auto", clientRequestId }) {
    // 1. Prefer local T3 /mcp `t3_thread_send` for true live steer / restart / wake.
    if (this.auth?.accessToken) {
      try {
        const res = await this.callMcpTool("t3_thread_send", {
          threadId,
          message,
          mode,
          ...(clientRequestId ? { clientRequestId } : {}),
        });
        if (res !== null) {
          return { delivered: true, via: "mcp-auto-steer", result: res };
        }
      } catch (err) {
        const msg = String(err?.message || err);
        // `mode: "restart"` requires an active running turn; if the thread is idle, wake it with `mode: "auto"`.
        if (mode === "restart" && /no running turn that can be restarted/i.test(msg)) {
          try {
            const retryRes = await this.callMcpTool("t3_thread_send", {
              threadId,
              message,
              mode: "auto",
              ...(clientRequestId ? { clientRequestId: `${clientRequestId}:idle` } : {}),
            });
            if (retryRes !== null) {
              return { delivered: true, via: "mcp-auto-steer", result: retryRes };
            }
          } catch (retryErr) {
            console.error(
              `[t3-client] MCP auto fallback after restart failed for ${threadId}:`,
              retryErr?.message || retryErr,
            );
          }
        } else {
          console.error(
            `[t3-client] MCP t3_thread_send failed for ${threadId}, falling back to local CLI:`,
            msg,
          );
        }
      }
    }

    // 2. Fallback: local `t3 thread send <threadId> - --json` via stdin (100% local, preserves multiline on Windows).
    const stdout = await new Promise((resolve, reject) => {
      const cliArgs = ["thread", "send", threadId, "-", "--json"];
      const child =
        process.platform === "win32"
          ? spawn("cmd.exe", ["/c", T3_CLI_PATH, ...cliArgs], {
              stdio: ["pipe", "pipe", "pipe"],
              windowsHide: true,
            })
          : spawn(T3_CLI_PATH, cliArgs, { stdio: ["pipe", "pipe", "pipe"] });
      const out = [];
      const err = [];
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {}
        reject(new Error("t3 thread send timed out after 30s"));
      }, 30_000);
      child.stdout.on("data", (d) => out.push(d));
      child.stderr.on("data", (d) => err.push(d));
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        const stdoutText = Buffer.concat(out).toString("utf8").trim();
        const stderrText = Buffer.concat(err).toString("utf8").trim();
        if (code !== 0) {
          return reject(new Error(stderrText || stdoutText || `t3 thread send exited ${code}`));
        }
        resolve(stdoutText);
      });
      child.stdin.end(message, "utf8");
    });
    let parsed;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      parsed = { raw: stdout };
    }
    return { delivered: true, via: "cli-fallback", result: parsed };
  }

  async listThreads(limit = 25) {
    if (this.auth?.accessToken) {
      const res = await this.callMcpTool("t3_thread_list", { allProjects: true, limit });
      if (res !== null) return res;
    }
    const args = ["thread", "list", "--json"];
    const { stdout } =
      process.platform === "win32"
        ? await execFileAsync("cmd.exe", ["/c", T3_CLI_PATH, ...args], { timeout: 15_000 })
        : await execFileAsync(T3_CLI_PATH, args, { timeout: 15_000 });
    return JSON.parse(stdout.trim());
  }

  onMilestone(fn) {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  startEventStream() {
    if (!this.auth?.accessToken) return;
    if (this.eventAbort) return;
    const ac = new AbortController();
    this.eventAbort = ac;
    this._pollMilestonesLoop(ac.signal).catch((err) => {
      if (!ac.signal.aborted) {
        console.error("[t3-client] milestone loop exited:", err?.message || err);
      }
    });
  }

  stopEventStream() {
    if (this.eventAbort) {
      this.eventAbort.abort();
      this.eventAbort = null;
    }
    this.eventStatus = "idle";
  }

  // Uses T3 Code's SEP-3415 `events/poll` JSON-RPC method over `/mcp` with our local OAuth token.
  async _pollMilestonesLoop(signal) {
    this.eventStatus = "live";
    let sessionId = null;

    const rpc = async (method, params) => {
      const headers = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${this.auth.accessToken}`,
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      };
      const res = await fetch(this.mcpUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params }),
        signal,
      });
      const sid = res.headers.get("mcp-session-id");
      if (sid) sessionId = sid;
      if (!res.ok) {
        throw new Error(`T3 MCP ${method} failed (${res.status})`);
      }
      const ct = res.headers.get("content-type") || "";
      const text = await res.text();
      if (ct.includes("text/event-stream")) {
        const dataLines = text
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim())
          .filter(Boolean);
        for (let i = dataLines.length - 1; i >= 0; i--) {
          try {
            const msg = JSON.parse(dataLines[i]);
            if (msg.result !== undefined || msg.error !== undefined) return msg;
          } catch {}
        }
        return {};
      }
      return JSON.parse(text);
    };

    try {
      await rpc("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "t3-board-bridge-events", version: "0.1.0" },
      });
    } catch (err) {
      this.eventStatus = `error:${err.message}`;
      return;
    }

    const eventTypes = ["thread.run_settled", "thread.needs_input"];
    const cursors = new Map();

    // Prime cursors so we only react to fresh events after startup.
    for (const type of eventTypes) {
      try {
        const res = await rpc("events/poll", {
          type,
          parameters: { includeSubagentChildren: true },
          maxEvents: 100,
        });
        if (res?.result?.cursor) cursors.set(type, res.result.cursor);
      } catch {}
    }

    while (!signal.aborted) {
      for (const type of eventTypes) {
        if (signal.aborted) break;
        try {
          const res = await rpc("events/poll", {
            type,
            parameters: { includeSubagentChildren: true },
            ...(cursors.has(type) ? { cursor: cursors.get(type) } : {}),
            maxEvents: 100,
          });
          const page = res?.result;
          if (page?.cursor) {
            cursors.set(type, page.cursor);
            this.lastEventCursor = page.cursor;
          }
          for (const ev of page?.events || []) {
            for (const fn of this.eventListeners) {
              try {
                await fn(ev.data ?? ev);
              } catch (e) {
                console.error("[t3-client] milestone listener error:", e?.message || e);
              }
            }
          }
          this.eventStatus = "live";
        } catch (err) {
          if (signal.aborted) break;
          this.eventStatus = "retrying";
          await new Promise((r) => setTimeout(r, 4000));
        }
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}
