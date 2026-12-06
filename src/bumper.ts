import type { APIMessage } from "discord-api-types/v10";
import type { AppConfig } from "./config";
import { DiscordGatewayDisconnectedError, DiscordRateLimitError } from "./discord";
import type { Logger } from "./logger";
import { calculateCooldownMs, formatDuration } from "./scheduler";
import { sendWebhookNotification, WEBHOOK_COLORS } from "./webhook";

export interface BumpTransport {
  isConnected(): boolean;
  triggerBump(
    channelId: string,
    disboardBotId: string,
  ): Promise<{ channelName?: string; reply: APIMessage | null }>;
}

const BASE_RETRY_MS = 15_000;
const MAX_RETRY_MS = 15 * 60_000;
const COOLDOWN_BUFFER_MS = 60_000;

function stripDisboardPromo(text: string): string {
  return text.split(/\n\s*\*\*Bump sooner with DISBOARD Pro\./i)[0]?.trim() ?? text.trim();
}

export function extractDisboardReply(message: APIMessage | null): string | null {
  if (!message) return null;
  const parts: string[] = [];

  if (typeof message.content === "string" && message.content.trim() !== "") {
    parts.push(stripDisboardPromo(message.content));
  }

  if (Array.isArray(message.embeds)) {
    for (const embed of message.embeds) {
      if (embed.description?.trim()) {
        parts.push(stripDisboardPromo(embed.description));
      } else if (embed.title?.trim()) {
        parts.push(embed.title.trim());
      }
    }
  }

  const combined = parts.filter(Boolean).join(" — ");
  return combined !== "" ? combined : null;
}

export function parseDisboardCooldownMinutes(replyText: string): number | null {
  const match = replyText.match(/please wait another\s+(\d+)\s+minute/i);
  if (!match?.[1]) return null;
  const minutes = Number(match[1]);
  return Number.isFinite(minutes) && minutes > 0 ? minutes : null;
}

export interface ChannelBumpResult {
  status: "success" | "cooldown" | "paused" | "error";
  nextDelayMs?: number;
  waitMinutes?: number;
  reply?: string | null;
}

interface ChannelState {
  timer: ReturnType<typeof setTimeout> | null;
  consecutiveFailures: number;
  running: boolean;
}

export class BumpRunner {
  private readonly channels = new Map<string, ChannelState>();
  private stopped = false;
  private paused = false;

  constructor(
    private readonly transport: BumpTransport,
    private readonly config: AppConfig,
    private readonly logger: Logger,
    private readonly rng: () => number = Math.random,
  ) {
    for (const channelId of config.channelIds) {
      this.channels.set(channelId, {
        timer: null,
        consecutiveFailures: 0,
        running: false,
      });
    }
  }

  start(): void {
    this.stopped = false;
    this.paused = false;
    this.logger.info("Starting per-channel autobump scheduler", {
      channels: this.config.channelIds,
      disboardBotId: this.config.disboardBotId,
    });
    for (const channelId of this.config.channelIds) {
      this.scheduleChannel(channelId, 0);
    }
  }

  pause(): void {
    if (this.paused || this.stopped) return;
    this.paused = true;
    for (const state of this.channels.values()) {
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
    }
    this.logger.warn("Paused bump timers while Discord Gateway is disconnected");
  }

  resume(): void {
    if (!this.paused || this.stopped) return;
    this.paused = false;
    this.logger.info("Resuming per-channel bump timers after Gateway reconnect");
    for (const channelId of this.config.channelIds) {
      this.scheduleChannel(channelId, 2_000);
    }
  }

  stop(): void {
    this.stopped = true;
    this.paused = true;
    for (const state of this.channels.values()) {
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
    }
    this.logger.info("Autobump scheduler stopped");
  }

  private scheduleChannel(channelId: string, delayMs: number): void {
    if (this.stopped || this.paused) return;
    const state = this.channels.get(channelId);
    if (!state) return;

    if (state.timer) {
      clearTimeout(state.timer);
    }
    state.timer = setTimeout(() => {
      void this.tickChannel(channelId);
    }, delayMs);
  }

  async bumpChannel(channelId: string): Promise<ChannelBumpResult> {
    const state = this.channels.get(channelId);
    if (!state) {
      return { status: "error", nextDelayMs: BASE_RETRY_MS };
    }

    if (!this.transport.isConnected()) {
      return { status: "paused" };
    }

    try {
      const { channelName, reply: rawReply } = await this.transport.triggerBump(
        channelId,
        this.config.disboardBotId,
      );
      const reply = extractDisboardReply(rawReply);
      const waitMinutes = reply ? parseDisboardCooldownMinutes(reply) : null;

      if (waitMinutes !== null) {
        state.consecutiveFailures = 0;
        const nextDelayMs = waitMinutes * 60_000 + COOLDOWN_BUFFER_MS;
        this.logger.warn("Disboard bump is on cooldown", {
          channelId,
          channelName,
          waitMinutes,
          reply,
        });

        await sendWebhookNotification(
          this.config.webhookUrl,
          {
            title: "Disboard Bump On Cooldown",
            description: `Disboard reported a cooldown in <#${channelId}> (${waitMinutes}m remaining).`,
            color: WEBHOOK_COLORS.INFO,
          },
          this.logger,
        );

        return { status: "cooldown", nextDelayMs, waitMinutes, reply };
      }

      state.consecutiveFailures = 0;
      const nextDelayMs = calculateCooldownMs(this.config, this.rng);
      this.logger.info("Bump command sent successfully", {
        channelId,
        channelName,
        ...(reply ? { reply } : {}),
      });

      await sendWebhookNotification(
        this.config.webhookUrl,
        {
          title: "Disboard Bump Sent",
          description: `Triggered \`/bump\` in <#${channelId}>.`,
          color: WEBHOOK_COLORS.SUCCESS,
          fields: reply ? [{ name: "Disboard Reply", value: reply.slice(0, 1024) }] : [],
        },
        this.logger,
      );

      return { status: "success", nextDelayMs, reply };
    } catch (error) {
      if (error instanceof DiscordGatewayDisconnectedError) {
        return { status: "paused" };
      }

      state.consecutiveFailures += 1;
      const backoffMs =
        error instanceof DiscordRateLimitError
          ? error.retryAfterMs
          : Math.min(BASE_RETRY_MS * 2 ** (state.consecutiveFailures - 1), MAX_RETRY_MS);

      const message = error instanceof Error ? error.message : String(error);
      this.logger.error("Error executing /bump command", {
        channelId,
        consecutiveFailures: state.consecutiveFailures,
        error: message,
      });

      await sendWebhookNotification(
        this.config.webhookUrl,
        {
          title: "Disboard Bump Failed",
          description: `Failed to trigger \`/bump\` in <#${channelId}>: ${message}`,
          color: WEBHOOK_COLORS.ERROR,
        },
        this.logger,
      );

      return { status: "error", nextDelayMs: backoffMs };
    }
  }

  private async tickChannel(channelId: string): Promise<void> {
    if (this.stopped || this.paused) return;
    const state = this.channels.get(channelId);
    if (!state || state.running) return;

    state.running = true;
    try {
      const result = await this.bumpChannel(channelId);
      if (this.stopped || this.paused || result.status === "paused") return;

      const delayMs = result.nextDelayMs ?? BASE_RETRY_MS;
      this.logger.info(`Next bump for channel ${channelId} in ${formatDuration(delayMs)}`, {
        channelId,
        nextDelayMs: delayMs,
      });
      this.scheduleChannel(channelId, delayMs);
    } finally {
      state.running = false;
    }
  }
}
