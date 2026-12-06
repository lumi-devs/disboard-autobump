import {
  type APIApplicationCommand,
  type APIChannel,
  type APIMessage,
  type APIUser,
  ApplicationCommandType,
  GatewayCloseCodes,
  GatewayDispatchEvents,
  GatewayOpcodes,
  type GatewayReceivePayload,
  type GatewaySendPayload,
  InteractionType,
  type RESTError,
} from "discord-api-types/v10";
import type { Logger } from "./logger";

const DISCORD_API_BASE = "https://discord.com/api/v10";
const DEFAULT_GATEWAY_URL = "wss://gateway.discord.gg/?v=10&encoding=json";
const DISCORD_EPOCH = 1420070400000n;
const REPLY_TIMEOUT_MS = 12_000;

const FATAL_CLOSE_CODES = new Set<number>([
  GatewayCloseCodes.AuthenticationFailed,
  GatewayCloseCodes.InvalidShard,
  GatewayCloseCodes.ShardingRequired,
  GatewayCloseCodes.InvalidIntents,
  GatewayCloseCodes.DisallowedIntents,
]);

export class DiscordRateLimitError extends Error {
  constructor(
    public readonly retryAfterMs: number,
    message = `Rate limited by Discord API (retry after ${retryAfterMs}ms)`,
  ) {
    super(message);
    this.name = "DiscordRateLimitError";
  }
}

export class DiscordGatewayDisconnectedError extends Error {
  constructor(message = "Discord Gateway is not connected") {
    super(message);
    this.name = "DiscordGatewayDisconnectedError";
  }
}

function generateNonce(): string {
  const ts = BigInt(Date.now()) - DISCORD_EPOCH;
  const rand = BigInt(Math.floor(Math.random() * 4096));
  return ((ts << 22n) | rand).toString();
}

export interface DiscordClientEvents {
  onReady?: (user: APIUser) => void;
  onResumed?: () => void;
  onDisconnect?: (code: number, reason: string) => void;
  onFatalError?: (code: number, reason: string) => void;
}

interface ApplicationCommandIndexResponse {
  applications?: Array<{ id: string; bot_id?: string }>;
  application_commands?: Array<APIApplicationCommand & { name_default?: string }>;
}

export class RawDiscordClient {
  private ws: WebSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatJitterTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  private seq: number | null = null;
  private sessionId: string | null = null;
  private resumeGatewayUrl: string | null = null;
  private ackReceived = true;
  private connected = false;
  private destroyed = false;
  private reconnectAttempts = 0;

  private readonly channelCache = new Map<string, APIChannel>();
  private readonly commandCache = new Map<
    string,
    { applicationId: string; command: APIApplicationCommand & { name_default?: string } }
  >();
  private readonly messageWaiters = new Set<{
    nonce: string;
    channelId: string;
    authorId: string;
    resolve: (msg: APIMessage) => void;
  }>();

  constructor(
    private readonly token: string,
    private readonly logger: Logger,
    private readonly events: DiscordClientEvents = {},
  ) {}

  isConnected(): boolean {
    return this.connected && this.sessionId !== null;
  }

  connect(): void {
    this.destroyed = false;
    this.openSocket(this.resumeGatewayUrl ?? DEFAULT_GATEWAY_URL, false);
  }

  destroy(): void {
    this.destroyed = true;
    this.connected = false;
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.close(1000, "Client shutdown");
      } catch {
        // ignore close errors during shutdown
      }
      this.ws = null;
    }
  }

  private clearTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.heartbeatJitterTimer) {
      clearTimeout(this.heartbeatJitterTimer);
      this.heartbeatJitterTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private openSocket(url: string, isResume: boolean): void {
    if (this.destroyed) return;
    this.clearTimers();

    const wsUrl = url.includes("?") ? url : `${url}?v=10&encoding=json`;
    this.logger.debug("Connecting to Discord Gateway", { url: wsUrl, isResume });

    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.addEventListener("message", (event) => {
      try {
        const payload = JSON.parse(String(event.data)) as GatewayReceivePayload;
        this.handlePayload(payload, isResume);
      } catch (error) {
        this.logger.warn("Failed to parse Gateway payload", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });

    ws.addEventListener("close", (event) => {
      this.connected = false;
      this.clearTimers();
      if (this.ws === ws) {
        this.ws = null;
      }

      if (this.destroyed) return;

      const reason = event.reason || "Unknown";
      this.logger.warn("Discord Gateway disconnected", {
        code: event.code,
        reason,
      });

      if (FATAL_CLOSE_CODES.has(event.code)) {
        this.logger.error("Fatal Discord Gateway close code; stopping reconnects", {
          code: event.code,
          reason,
        });
        this.events.onFatalError?.(event.code, reason);
        return;
      }

      this.events.onDisconnect?.(event.code, reason);
      this.scheduleReconnect();
    });

    ws.addEventListener("error", () => {
      this.logger.warn("Discord Gateway WebSocket error");
    });
  }

  private scheduleReconnect(forceFresh = false): void {
    if (this.destroyed) return;
    if (forceFresh) {
      this.sessionId = null;
      this.seq = null;
      this.resumeGatewayUrl = null;
    }

    this.reconnectAttempts += 1;
    const delayMs = Math.min(1000 * 2 ** (this.reconnectAttempts - 1), 60_000);
    this.logger.info(`Reconnecting to Discord Gateway in ${Math.round(delayMs / 1000)}s`, {
      attempt: this.reconnectAttempts,
      canResume: this.sessionId !== null,
    });

    this.reconnectTimer = setTimeout(() => {
      const canResume = this.sessionId !== null && this.seq !== null;
      const targetUrl = canResume
        ? (this.resumeGatewayUrl ?? DEFAULT_GATEWAY_URL)
        : DEFAULT_GATEWAY_URL;
      this.openSocket(targetUrl, canResume);
    }, delayMs);
  }

  private sendPayload(payload: GatewaySendPayload): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(payload));
  }

  private startHeartbeat(intervalMs: number): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.heartbeatJitterTimer) clearTimeout(this.heartbeatJitterTimer);
    this.ackReceived = true;

    const sendBeat = () => {
      if (!this.ackReceived) {
        this.logger.warn("Missed Gateway heartbeat ACK; closing socket to reconnect");
        this.ws?.close(4000, "Missed heartbeat ACK");
        return;
      }
      this.ackReceived = false;
      this.sendPayload({ op: GatewayOpcodes.Heartbeat, d: this.seq });
    };

    const jitter = Math.floor(intervalMs * Math.random());
    this.heartbeatJitterTimer = setTimeout(() => {
      sendBeat();
      this.heartbeatTimer = setInterval(sendBeat, intervalMs);
    }, jitter);
  }

  private sendIdentify(): void {
    // User/selfbot Identify omits `intents` (which is bot-only in Gateway v10)
    this.sendPayload({
      op: GatewayOpcodes.Identify,
      d: {
        token: this.token,
        properties: {
          os: "linux",
          browser: "Discord Client",
          device: "",
        },
      } as unknown as Extract<GatewaySendPayload, { op: GatewayOpcodes.Identify }>["d"],
    });
  }

  private sendResume(): void {
    if (!this.sessionId || this.seq === null) return;
    this.sendPayload({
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
      case GatewayOpcodes.Hello: {
        this.startHeartbeat(payload.d.heartbeat_interval);
        if (isResume && this.sessionId && this.seq !== null) {
          this.sendResume();
        } else {
          this.sendIdentify();
        }
        break;
      }
      case GatewayOpcodes.HeartbeatAck: {
        this.ackReceived = true;
        break;
      }
      case GatewayOpcodes.Heartbeat: {
        this.sendPayload({ op: GatewayOpcodes.Heartbeat, d: this.seq });
        break;
      }
      case GatewayOpcodes.Reconnect: {
        this.logger.info("Gateway requested reconnect (OP 7)");
        this.ws?.close(4000, "Gateway requested reconnect");
        break;
      }
      case GatewayOpcodes.InvalidSession: {
        const resumable = payload.d;
        this.logger.warn("Gateway invalid session (OP 9)", { resumable });
        this.ws?.close(4000, "Invalid session");
        if (!resumable) {
          this.sessionId = null;
          this.seq = null;
          this.resumeGatewayUrl = null;
        }
        break;
      }
      case GatewayOpcodes.Dispatch: {
        this.handleDispatch(payload);
        break;
      }
    }
  }

  private handleDispatch(
    payload: Extract<GatewayReceivePayload, { op: GatewayOpcodes.Dispatch }>,
  ): void {
    if (payload.t === GatewayDispatchEvents.Ready) {
      this.sessionId = payload.d.session_id;
      this.resumeGatewayUrl = payload.d.resume_gateway_url;
      this.connected = true;
      this.reconnectAttempts = 0;
      this.events.onReady?.(payload.d.user);
      return;
    }

    if (payload.t === GatewayDispatchEvents.Resumed) {
      this.connected = true;
      this.reconnectAttempts = 0;
      this.logger.info("Discord Gateway session resumed");
      this.events.onResumed?.();
      return;
    }

    if (payload.t === GatewayDispatchEvents.MessageCreate) {
      const msg = payload.d;
      for (const waiter of this.messageWaiters) {
        const matchesNonce = msg.nonce !== undefined && String(msg.nonce) === waiter.nonce;
        const matchesChannelAuthor =
          msg.channel_id === waiter.channelId && msg.author.id === waiter.authorId;
        if (matchesNonce || matchesChannelAuthor) {
          this.messageWaiters.delete(waiter);
          waiter.resolve(msg);
        }
      }
    }
  }

  private async restRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
    const isFormData = init.body instanceof FormData;
    const headers: Record<string, string> = {
      Authorization: this.token,
      "User-Agent":
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      ...(isFormData ? {} : { "Content-Type": "application/json" }),
      ...(init.headers as Record<string, string> | undefined),
    };

    const response = await fetch(`${DISCORD_API_BASE}${path}`, {
      ...init,
      headers,
    });

    if (response.status === 429) {
      let retryAfterSec = 15;
      try {
        const body = (await response.json()) as { retry_after?: number };
        if (typeof body.retry_after === "number" && body.retry_after > 0) {
          retryAfterSec = body.retry_after;
        }
      } catch {
        const header = response.headers.get("retry-after");
        if (header && Number.isFinite(Number(header))) {
          retryAfterSec = Number(header);
        }
      }
      throw new DiscordRateLimitError(Math.round(retryAfterSec * 1000));
    }

    if (!response.ok) {
      let detail = "";
      try {
        const errBody = (await response.json()) as RESTError;
        detail = `${errBody.code}: ${errBody.message}`;
      } catch {
        detail = (await response.text()).slice(0, 300);
      }
      throw new Error(`Discord REST ${response.status} on ${path}: ${detail}`);
    }

    if (response.status === 204) {
      return undefined as T;
    }

    return (await response.json()) as T;
  }

  async getChannel(channelId: string): Promise<APIChannel> {
    const cached = this.channelCache.get(channelId);
    if (cached) return cached;

    const info = await this.restRequest<APIChannel>(`/channels/${channelId}`);
    this.channelCache.set(channelId, info);
    return info;
  }

  async findBumpCommand(
    channelId: string,
    guildId: string | undefined,
    disboardBotId: string,
  ): Promise<{
    applicationId: string;
    command: APIApplicationCommand & { name_default?: string };
  }> {
    const cacheKey = `${guildId ?? channelId}:${disboardBotId}`;
    const cached = this.commandCache.get(cacheKey);
    if (cached) return cached;

    const indexPath = guildId
      ? `/guilds/${guildId}/application-command-index`
      : `/channels/${channelId}/application-command-index`;

    const res = await this.restRequest<ApplicationCommandIndexResponse>(indexPath);
    const app = res.applications?.find((a) => a.id === disboardBotId || a.bot_id === disboardBotId);
    const applicationId = app?.id ?? disboardBotId;

    const cmd = res.application_commands?.find(
      (c) => c.application_id === applicationId && (c.name === "bump" || c.name_default === "bump"),
    );

    if (!cmd) {
      throw new Error(
        `'/bump' application command for bot ${disboardBotId} not found in channel ${channelId}`,
      );
    }

    const entry = { applicationId, command: cmd };
    this.commandCache.set(cacheKey, entry);
    return entry;
  }

  private waitForReply(
    nonce: string,
    channelId: string,
    authorId: string,
  ): Promise<APIMessage | null> {
    return new Promise((resolve) => {
      const waiter = {
        nonce,
        channelId,
        authorId,
        resolve: (msg: APIMessage) => {
          clearTimeout(timer);
          resolve(msg);
        },
      };
      const timer = setTimeout(() => {
        this.messageWaiters.delete(waiter);
        resolve(null);
      }, REPLY_TIMEOUT_MS);

      this.messageWaiters.add(waiter);
    });
  }

  async triggerBump(
    channelId: string,
    disboardBotId: string,
  ): Promise<{ channelName?: string; reply: APIMessage | null }> {
    if (!this.isConnected() || !this.sessionId) {
      throw new DiscordGatewayDisconnectedError();
    }

    const channel = await this.getChannel(channelId);
    const guildId = "guild_id" in channel ? channel.guild_id : undefined;
    const channelName =
      "name" in channel && typeof channel.name === "string" ? channel.name : undefined;

    const { applicationId, command } = await this.findBumpCommand(
      channelId,
      guildId,
      disboardBotId,
    );

    const nonce = generateNonce();
    const replyPromise = this.waitForReply(nonce, channelId, disboardBotId);

    const payload = {
      type: InteractionType.ApplicationCommand,
      application_id: applicationId,
      guild_id: guildId,
      channel_id: channelId,
      session_id: this.sessionId,
      data: {
        version: command.version,
        id: command.id,
        name: command.name_default || command.name,
        type: command.type ?? ApplicationCommandType.ChatInput,
        options: [],
        attachments: [],
      },
      nonce,
    };

    const form = new FormData();
    form.append("payload_json", JSON.stringify(payload));

    await this.restRequest<void>("/interactions", {
      method: "POST",
      body: form,
    });

    const reply = await replyPromise;
    return { channelName, reply };
  }
}
