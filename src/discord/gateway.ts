import {
  ActivityType,
  type APIMessage,
  GatewayCloseCodes,
  GatewayDispatchEvents,
  GatewayOpcodes,
  type GatewayReceivePayload,
  type GatewaySendPayload,
  type PresenceUpdateStatus,
} from "discord-api-types/v10";
import type { Logger } from "../logger";
import type { DiscordClientEvents, PresenceConfig } from "./types";

const DEFAULT_GATEWAY_URL = "wss://gateway.discord.gg/?v=10&encoding=json";
const BASE_RECONNECT_DELAY_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 60_000;

const FATAL_CLOSE_CODES = new Set<number>([
  GatewayCloseCodes.AuthenticationFailed,
  GatewayCloseCodes.InvalidShard,
  GatewayCloseCodes.ShardingRequired,
  GatewayCloseCodes.InvalidIntents,
  GatewayCloseCodes.DisallowedIntents,
]);

export interface GatewayHandlers extends DiscordClientEvents {
  presence?: PresenceConfig;
  onMessageCreate?: (message: APIMessage) => void;
}

export class DiscordGateway {
  private ws: WebSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatJitterTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  private seq: number | null = null;
  private sessionId: string | null = null;
  private resumeUrl: string | null = null;
  private ackReceived = true;
  private connected = false;
  private destroyed = false;
  private reconnectAttempts = 0;

  constructor(
    private readonly token: string,
    private readonly logger: Logger,
    private readonly handlers: GatewayHandlers = {},
  ) {}

  isConnected(): boolean {
    return this.connected && this.sessionId !== null;
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  connect(): void {
    this.destroyed = false;
    this.openSocket(this.resumeUrl ?? DEFAULT_GATEWAY_URL, false);
  }

  destroy(): void {
    this.destroyed = true;
    this.connected = false;
    this.clearTimers();
    this.closeActiveSocket(1000, "Client shutdown");
  }

  private clearHeartbeatTimers(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.heartbeatJitterTimer) clearTimeout(this.heartbeatJitterTimer);
    this.heartbeatTimer = null;
    this.heartbeatJitterTimer = null;
  }

  private clearTimers(): void {
    this.clearHeartbeatTimers();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private closeActiveSocket(code: number, reason: string): void {
    const ws = this.ws;
    if (!ws) return;
    this.ws = null;
    try {
      ws.close(code, reason);
    } catch {
      // Ignore close errors during teardown or replacement.
    }
  }

  private openSocket(url: string, isResume: boolean): void {
    if (this.destroyed) return;
    this.clearTimers();
    this.closeActiveSocket(1000, "Reopening connection");

    const wsUrl = url.includes("?") ? url : `${url}?v=10&encoding=json`;
    this.logger.debug("Connecting to Discord Gateway", { url: wsUrl, isResume });

    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.addEventListener("message", (event) => {
      if (this.ws !== ws) return;
      try {
        const payload = JSON.parse(String(event.data)) as GatewayReceivePayload;
        this.handlePayload(payload, isResume);
      } catch (error) {
        this.logger.warn("Failed to parse Gateway payload", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });

    ws.addEventListener("close", (event) => this.handleClose(ws, event.code, event.reason));
    ws.addEventListener("error", () => {
      if (this.ws === ws) {
        this.logger.warn("Discord Gateway WebSocket error");
      }
    });
  }

  private handleClose(ws: WebSocket, code: number, rawReason: string): void {
    if (this.ws !== ws) return;

    this.ws = null;
    this.connected = false;
    this.clearTimers();
    if (this.destroyed) return;

    const reason = rawReason || "Unknown";
    this.logger.warn("Discord Gateway disconnected", { code, reason });

    if (FATAL_CLOSE_CODES.has(code)) {
      this.logger.error("Fatal Discord Gateway close code; stopping reconnects", { code, reason });
      this.handlers.onFatalError?.(code, reason);
      return;
    }

    this.handlers.onDisconnect?.(code, reason);
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.destroyed) return;
    this.reconnectAttempts += 1;
    const delayMs = Math.min(
      BASE_RECONNECT_DELAY_MS * 2 ** (this.reconnectAttempts - 1),
      MAX_RECONNECT_DELAY_MS,
    );
    const canResume = this.sessionId !== null && this.seq !== null;

    this.logger.info(`Reconnecting to Discord Gateway in ${Math.round(delayMs / 1000)}s`, {
      attempt: this.reconnectAttempts,
      canResume,
    });

    this.reconnectTimer = setTimeout(() => {
      const targetUrl = canResume ? (this.resumeUrl ?? DEFAULT_GATEWAY_URL) : DEFAULT_GATEWAY_URL;
      this.openSocket(targetUrl, canResume);
    }, delayMs);
  }

  private send(payload: GatewaySendPayload): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  private startHeartbeat(intervalMs: number): void {
    this.clearHeartbeatTimers();
    this.ackReceived = true;

    const beat = () => {
      if (!this.ackReceived) {
        this.logger.warn("Missed Gateway heartbeat ACK; reconnecting");
        this.ws?.close(4000, "Missed heartbeat ACK");
        return;
      }
      this.ackReceived = false;
      this.send({ op: GatewayOpcodes.Heartbeat, d: this.seq });
    };

    const jitter = Math.floor(intervalMs * Math.random());
    this.heartbeatJitterTimer = setTimeout(() => {
      beat();
      this.heartbeatTimer = setInterval(beat, intervalMs);
    }, jitter);
  }

  private buildPresence() {
    const status = (this.handlers.presence?.status ?? "invisible") as PresenceUpdateStatus;
    const customStatus = this.handlers.presence?.customStatus;
    const activities = customStatus
      ? [{ name: "Custom Status", type: ActivityType.Custom, state: customStatus }]
      : [];

    return {
      status,
      since: 0,
      activities,
      afk: status === "idle",
    };
  }

  updatePresence(): void {
    this.send({
      op: GatewayOpcodes.PresenceUpdate,
      d: this.buildPresence(),
    });
  }

  private sendIdentify(): void {
    // Matches discord.py-self user Identify shape (omits bot-only `intents`)
    this.send({
      op: GatewayOpcodes.Identify,
      d: {
        token: this.token,
        capabilities: 16381,
        properties: {
          os: "Linux",
          browser: "Chrome",
          device: "",
        },
        presence: this.buildPresence(),
        compress: false,
        client_state: { guild_versions: {} },
      } as unknown as Extract<GatewaySendPayload, { op: GatewayOpcodes.Identify }>["d"],
    });
  }

  private sendResume(): void {
    if (!this.sessionId || this.seq === null) return;
    this.send({
      op: GatewayOpcodes.Resume,
      d: {
        token: this.token,
        session_id: this.sessionId,
        seq: this.seq,
      },
    });
  }

  private handlePayload(payload: GatewayReceivePayload, isResume: boolean): void {
    if (typeof payload.s === "number") {
      this.seq = payload.s;
    }

    switch (payload.op) {
      case GatewayOpcodes.Hello:
        this.startHeartbeat(payload.d.heartbeat_interval);
        if (isResume && this.sessionId && this.seq !== null) {
          this.sendResume();
        } else {
          this.sendIdentify();
        }
        break;
      case GatewayOpcodes.HeartbeatAck:
        this.ackReceived = true;
        break;
      case GatewayOpcodes.Heartbeat:
        this.send({ op: GatewayOpcodes.Heartbeat, d: this.seq });
        break;
      case GatewayOpcodes.Reconnect:
        this.logger.info("Gateway requested reconnect (OP 7)");
        this.ws?.close(4000, "Gateway requested reconnect");
        break;
      case GatewayOpcodes.InvalidSession:
        this.logger.warn("Gateway invalid session (OP 9)", { resumable: payload.d });
        if (!payload.d) {
          this.sessionId = null;
          this.seq = null;
          this.resumeUrl = null;
        }
        this.ws?.close(4000, "Invalid session");
        break;
      case GatewayOpcodes.Dispatch:
        this.handleDispatch(payload);
        break;
    }
  }

  private handleDispatch(
    payload: Extract<GatewayReceivePayload, { op: GatewayOpcodes.Dispatch }>,
  ): void {
    switch (payload.t) {
      case GatewayDispatchEvents.Ready:
        this.sessionId = payload.d.session_id;
        this.resumeUrl = payload.d.resume_gateway_url;
        this.connected = true;
        this.reconnectAttempts = 0;
        this.handlers.onReady?.(payload.d.user);
        break;
      case GatewayDispatchEvents.Resumed:
        this.connected = true;
        this.reconnectAttempts = 0;
        this.logger.info("Discord Gateway session resumed");
        this.handlers.onResumed?.();
        break;
      case GatewayDispatchEvents.MessageCreate:
        this.handlers.onMessageCreate?.(payload.d);
        break;
    }
  }
}
