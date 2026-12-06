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

interface MessageWaiter {
  nonce: string;
  channelId: string;
  authorId: string;
  resolve: (msg: APIMessage | null) => void;
}

function generateNonce(): string {
  const ts = BigInt(Date.now()) - DISCORD_EPOCH;
  const rand = BigInt(Math.floor(Math.random() * 4096));
  return ((ts << 22n) | rand).toString();
}

export class RawDiscordClient {
  private readonly gateway: DiscordGateway;
  private readonly rest: DiscordRest;
  private readonly waiters = new Set<MessageWaiter>();

  constructor(
    token: string,
    logger: Logger,
    events: DiscordClientEvents & { presence?: PresenceConfig } = {},
  ) {
    this.rest = new DiscordRest(token);
    this.gateway = new DiscordGateway(token, logger, {
      ...events,
      onMessageCreate: (msg) => this.handleMessageCreate(msg),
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
    for (const waiter of this.waiters) {
      waiter.resolve(null);
    }
  }

  private handleMessageCreate(msg: APIMessage): void {
    for (const waiter of this.waiters) {
      const matchesNonce = msg.nonce !== undefined && String(msg.nonce) === waiter.nonce;
      const matchesChannelAuthor =
        msg.channel_id === waiter.channelId && msg.author.id === waiter.authorId;

      if (matchesNonce || matchesChannelAuthor) {
        waiter.resolve(msg);
      }
    }
  }

  private createReplyWaiter(
    nonce: string,
    channelId: string,
    authorId: string,
  ): { promise: Promise<APIMessage | null>; cancel: () => void } {
    let settle!: (msg: APIMessage | null) => void;
    let timer: ReturnType<typeof setTimeout>;

    const waiter: MessageWaiter = {
      nonce,
      channelId,
      authorId,
      resolve: (msg) => {
        clearTimeout(timer);
        this.waiters.delete(waiter);
        settle(msg);
      },
    };

    const promise = new Promise<APIMessage | null>((resolve) => {
      settle = resolve;
      timer = setTimeout(() => waiter.resolve(null), REPLY_TIMEOUT_MS);
      this.waiters.add(waiter);
    });

    return {
      promise,
      cancel: () => waiter.resolve(null),
    };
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
    const replyWaiter = this.createReplyWaiter(nonce, channelId, disboardBotId);

    try {
      await this.rest.sendSlashInteraction({
        sessionId,
        channelId,
        guildId,
        entry,
        nonce,
      });
    } catch (error) {
      replyWaiter.cancel();
      throw error;
    }

    const reply = await replyWaiter.promise;
    return { channelName, reply };
  }
}
