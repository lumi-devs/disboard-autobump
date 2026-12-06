import {
  type APIChannel,
  ApplicationCommandType,
  InteractionType,
  type RESTError,
} from "discord-api-types/v10";
import {
  type ApplicationCommandIndexResponse,
  type CachedSlashCommand,
  DiscordRateLimitError,
} from "./types";

const DISCORD_API_BASE = "https://discord.com/api/v10";
const DEFAULT_RATE_LIMIT_MS = 15_000;
const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export class DiscordRest {
  private readonly channelCache = new Map<string, APIChannel>();
  private readonly commandCache = new Map<string, CachedSlashCommand>();

  constructor(private readonly token: string) {}

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const isFormData = init.body instanceof FormData;
    const response = await fetch(`${DISCORD_API_BASE}${path}`, {
      ...init,
      headers: {
        Authorization: this.token,
        "User-Agent": USER_AGENT,
        ...(isFormData ? {} : { "Content-Type": "application/json" }),
        ...(init.headers as Record<string, string> | undefined),
      },
    });

    if (response.status === 429) {
      const retryMs = await this.parseRateLimitMs(response);
      throw new DiscordRateLimitError(retryMs);
    }

    if (!response.ok) {
      const detail = await this.parseErrorDetail(response);
      throw new Error(`Discord REST ${response.status} on ${path}: ${detail}`);
    }

    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }

  private async parseRateLimitMs(response: Response): Promise<number> {
    try {
      const body = (await response.json()) as { retry_after?: number };
      if (typeof body.retry_after === "number" && body.retry_after > 0) {
        return Math.round(body.retry_after * 1000);
      }
    } catch {
      // Fall back to the Retry-After header when the body is not JSON.
    }

    const headerSeconds = Number(response.headers.get("retry-after"));
    if (Number.isFinite(headerSeconds) && headerSeconds > 0) {
      return Math.round(headerSeconds * 1000);
    }

    return DEFAULT_RATE_LIMIT_MS;
  }

  private async parseErrorDetail(response: Response): Promise<string> {
    try {
      const err = (await response.json()) as RESTError;
      return `${err.code}: ${err.message}`;
    } catch {
      return (await response.text()).slice(0, 300);
    }
  }

  async getChannel(channelId: string): Promise<APIChannel> {
    const cached = this.channelCache.get(channelId);
    if (cached) return cached;

    const info = await this.request<APIChannel>(`/channels/${channelId}`);
    this.channelCache.set(channelId, info);
    return info;
  }

  async findSlashCommand(
    channelId: string,
    guildId: string | undefined,
    botOrAppId: string,
    commandName: string,
  ): Promise<CachedSlashCommand> {
    const cacheKey = `${guildId ?? channelId}:${botOrAppId}:${commandName}`;
    const cached = this.commandCache.get(cacheKey);
    if (cached) return cached;

    const indexPath = guildId
      ? `/guilds/${guildId}/application-command-index`
      : `/channels/${channelId}/application-command-index`;

    const res = await this.request<ApplicationCommandIndexResponse>(indexPath);
    const app = res.applications?.find((a) => a.id === botOrAppId || a.bot_id === botOrAppId);
    const applicationId = app?.id ?? botOrAppId;

    const command = res.application_commands?.find(
      (c) =>
        c.application_id === applicationId &&
        (c.name === commandName || c.name_default === commandName),
    );

    if (!command) {
      throw new Error(
        `'/${commandName}' application command for bot ${botOrAppId} not found in channel ${channelId}`,
      );
    }

    const entry = { applicationId, command };
    this.commandCache.set(cacheKey, entry);
    return entry;
  }

  async sendSlashInteraction(params: {
    sessionId: string;
    channelId: string;
    guildId?: string;
    entry: CachedSlashCommand;
    nonce: string;
  }): Promise<void> {
    const { sessionId, channelId, guildId, entry, nonce } = params;
    const payload = {
      type: InteractionType.ApplicationCommand,
      application_id: entry.applicationId,
      guild_id: guildId,
      channel_id: channelId,
      session_id: sessionId,
      data: {
        version: entry.command.version,
        id: entry.command.id,
        name: entry.command.name_default || entry.command.name,
        type: entry.command.type ?? ApplicationCommandType.ChatInput,
        options: [],
        attachments: [],
      },
      nonce,
    };

    const form = new FormData();
    form.append("payload_json", JSON.stringify(payload));

    await this.request<void>("/interactions", {
      method: "POST",
      body: form,
    });
  }
}
