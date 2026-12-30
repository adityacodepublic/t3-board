import {
  type SendToThreadInput,
  type SendToThreadResult,
  type StartT3AuthResult,
  type T3ClientStatus,
  type Unsubscribe,
  callT3,
  getHubStatus,
  sendToThread as hubSendToThread,
  startT3Auth,
  useT3Event,
} from "@gitcodepublic/t3-hub";

export interface T3MilestonePayload {
  type?: string;
  threadId?: string;
  status?: string;
  outcome?: string;
  [key: string]: unknown;
}

export interface BoardT3Status extends Omit<Partial<T3ClientStatus>, "authStatus"> {
  mode: "mcp-oauth" | "cli-fallback";
  oauthConnected: boolean;
  authStatus: T3ClientStatus["authStatus"] | "unknown";
  authWarning: string | null;
  eventStreamStatus: string;
  hubUrl?: string;
  hubError?: string;
  viaHub: true;
}

/**
 * Thin adapter delegating all T3 OAuth, MCP tool calls, sendToThread, and live
 * milestone events to the shared `@gitcodepublic/t3-hub` daemon.
 */
export class LocalT3Client {
  private eventListeners = new Set<(event: T3MilestonePayload) => unknown>();
  private unsubscribeEvents: Unsubscribe | null = null;
  private statusTimer: ReturnType<typeof setInterval> | null = null;
  private cachedStatus: BoardT3Status = {
    mcpUrl: undefined,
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

  constructor() {
    this._refreshStatus().catch(() => {});
  }

  private async _refreshStatus(): Promise<BoardT3Status> {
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
        hubError: (err as Error)?.message || String(err),
        viaHub: true,
      };
    }
    return this.cachedStatus;
  }

  getStatus(): BoardT3Status {
    return this.cachedStatus;
  }

  async startLocalOAuth(): Promise<StartT3AuthResult> {
    const out = await startT3Auth();
    await this._refreshStatus();
    return out;
  }

  async resetConnection(): Promise<void> {
    await this._refreshStatus();
  }

  async callMcpTool<T = Record<string, any>>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<T | null> {
    try {
      return await callT3<T>(name, args);
    } catch (err) {
      const msg = String((err as Error)?.message || "");
      if (/oauth is not connected|401|unauthorized/i.test(msg)) {
        await this._refreshStatus();
        return null;
      }
      throw err;
    }
  }

  async sendToThread({
    threadId,
    message,
    mode = "auto",
    clientRequestId,
  }: SendToThreadInput): Promise<SendToThreadResult> {
    const res = await hubSendToThread({ threadId, message, mode, clientRequestId });
    return {
      delivered: Boolean(res?.delivered ?? true),
      via: res?.via || "mcp-oauth",
      result: res?.result ?? res,
    };
  }

  onMilestone(fn: (event: T3MilestonePayload) => unknown): Unsubscribe {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  startEventStream(): void {
    if (this.unsubscribeEvents) return;
    this.unsubscribeEvents = useT3Event<T3MilestonePayload>(
      ["thread.run_settled", "thread.needs_input"],
      async (data, envelope) => {
        const event: T3MilestonePayload =
          data && typeof data === "object"
            ? { type: envelope?.type || data.type, ...data }
            : { type: envelope?.type, data };
        for (const fn of this.eventListeners) {
          try {
            await fn(event);
          } catch (err) {
            console.error("[t3-client] milestone listener error:", (err as Error)?.message || err);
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

  stopEventStream(): void {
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
