import {
  callT3,
  getHubStatus,
  sendToThread as hubSendToThread,
  startT3Auth,
  useT3Event,
} from "@gitcodepublic/t3-hub";

/**
 * Thin adapter delegating all T3 OAuth, MCP tool calls, sendToThread, and live
 * milestone events to the shared `@gitcodepublic/t3-hub` daemon.
 */
export class LocalT3Client {
  constructor() {
    this.eventListeners = new Set();
    this.unsubscribeEvents = null;
    this.statusTimer = null;
    this.cachedStatus = {
      mcpUrl: null,
      mode: "cli-fallback",
      oauthConnected: false,
      authStatus: "unknown",
      oauthExpiresAt: null,
      expiresInDays: null,
      authWarning: null,
      eventStreamStatus: "connecting",
      pendingOAuthUrl: null,
      viaHub: true,
    };
    this._refreshStatus().catch(() => {});
  }

  async _refreshStatus() {
    try {
      const hub = await getHubStatus();
      if (hub?.t3) {
        this.cachedStatus = {
          ...hub.t3,
          hubUrl: hub.hubUrl,
          viaHub: true,
        };
      }
    } catch (err) {
      this.cachedStatus = {
        ...this.cachedStatus,
        eventStreamStatus: "retrying",
        hubError: err?.message || String(err),
        viaHub: true,
      };
    }
    return this.cachedStatus;
  }

  getStatus() {
    return this.cachedStatus;
  }

  async startLocalOAuth() {
    const out = await startT3Auth();
    await this._refreshStatus();
    return out;
  }

  async resetConnection() {
    await this._refreshStatus();
  }

  async callMcpTool(name, args = {}) {
    try {
      return await callT3(name, args);
    } catch (err) {
      const msg = String(err?.message || "");
      if (/oauth is not connected|401|unauthorized/i.test(msg)) {
        await this._refreshStatus();
        return null;
      }
      throw err;
    }
  }

  async sendToThread({ threadId, message, mode = "auto", clientRequestId }) {
    const res = await hubSendToThread({ threadId, message, mode, clientRequestId });
    return {
      delivered: Boolean(res?.delivered ?? true),
      via: res?.via || "t3-hub",
      result: res?.result ?? res,
    };
  }

  onMilestone(fn) {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  startEventStream() {
    if (this.unsubscribeEvents) return;
    this.unsubscribeEvents = useT3Event(
      ["thread.run_settled", "thread.needs_input"],
      async (data, envelope) => {
        const event =
          data && typeof data === "object"
            ? { type: envelope?.type || data.type, ...data }
            : { type: envelope?.type, data };
        for (const fn of this.eventListeners) {
          try {
            await fn(event);
          } catch (err) {
            console.error("[t3-client] milestone listener error:", err?.message || err);
          }
        }
      },
      { foreground: true },
    );
    if (!this.statusTimer) {
      this.statusTimer = setInterval(() => {
        this._refreshStatus().catch(() => {});
      }, 30_000);
    }
    this._refreshStatus().catch(() => {});
  }

  stopEventStream() {
    if (this.unsubscribeEvents) {
      this.unsubscribeEvents();
      this.unsubscribeEvents = null;
    }
    if (this.statusTimer) {
      clearInterval(this.statusTimer);
      this.statusTimer = null;
    }
  }
}
