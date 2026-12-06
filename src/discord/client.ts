import type { APIMessage } from "discord-api-types/v10";
import type { Logger } from "../logger";
import { DiscordGateway } from "./gateway";
import { DiscordRest } from "./rest";
import {
  type DiscordClientEvents,
  DiscordGatewayDisconnectedError,
  type PresenceConfig,
} from "./types";

const DISCORD_EPOCH = 1420070400000n;
const REPLY_TIMEOUT_MS = 12_000;

function generateNonce(): string {
  const ts = BigInt(Date.now()) - DISCORD_EPOCH;
  const rand = BigInt(Math.floor(Math.random() * 4096));
  return ((ts << 22n) | rand).toString();
}

export class RawDiscordClient {
  private readonly gateway: DiscordGateway;
  private readonly rest: DiscordRest;
  private readonly waiters = new Set<(msg: APIMessage | null) => void>();

  constructor(
    token: string,
    logger: Logger,
    events: DiscordClientEvents & { presence?: PresenceConfig } = {},
  ) {
    this.rest = new DiscordRest(token);
    this.gateway = new DiscordGateway(token, logger, {
      ...events,
      onMessageCreate: (msg) => {
        for (const onMessage of this.waiters) onMessage(msg);
      },
    });
  }

  isConnected(): boolean {
    return this.gateway.isConnected();
  }

  connect(): void {
    this.gateway.connect();
  }

  updatePresence(): void {
    this.gateway.updatePresence();
  }

  destroy(): void {
    this.gateway.destroy();
    for (const settle of this.waiters) settle(null);
  }

  private createReplyWaiter(nonce: string, channelId: string, authorId: string) {
    let resolvePromise!: (msg: APIMessage | null) => void;
    const promise = new Promise<APIMessage | null>((resolve) => {
      resolvePromise = resolve;
    });

    const finish = (msg: APIMessage | null) => {
      clearTimeout(timer);
      this.waiters.delete(onMessage);
      resolvePromise(msg);
    };

    const onMessage = (msg: APIMessage | null) => {
      if (!msg) {
        finish(null);
        return;
      }
      const byNonce = msg.nonce !== undefined && String(msg.nonce) === nonce;
      const byAuthor = msg.channel_id === channelId && msg.author.id === authorId;
      if (byNonce || byAuthor) finish(msg);
    };

    const timer = setTimeout(() => finish(null), REPLY_TIMEOUT_MS);
    this.waiters.add(onMessage);
    return { promise, cancel: () => finish(null) };
  }

  async triggerBump(
    channelId: string,
    disboardBotId: string,
  ): Promise<{ channelName?: string; reply: APIMessage | null }> {
    const sessionId = this.gateway.getSessionId();
    if (!this.gateway.isConnected() || !sessionId) {
      throw new DiscordGatewayDisconnectedError();
    }

    const channel = await this.rest.getChannel(channelId);
    const guildId = "guild_id" in channel ? channel.guild_id : undefined;
    const channelName =
      "name" in channel && typeof channel.name === "string" ? channel.name : undefined;
    const entry = await this.rest.findSlashCommand(channelId, guildId, disboardBotId, "bump");

    const nonce = generateNonce();
    const waiter = this.createReplyWaiter(nonce, channelId, disboardBotId);
    try {
      await this.rest.sendSlashInteraction({ sessionId, channelId, guildId, entry, nonce });
      return { channelName, reply: await waiter.promise };
    } catch (error) {
      waiter.cancel();
      throw error;
    }
  }
}
