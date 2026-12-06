import type { AppConfig } from "./config";
import type { Logger } from "./logger";
import { calculateCooldownMs, formatDuration } from "./scheduler";
import { sendWebhookNotification, WEBHOOK_COLORS } from "./webhook";

export interface SlashCapableChannel {
  id: string;
  name?: string;
  sendSlash(target: string, commandName: string, ...args: unknown[]): Promise<unknown>;
}

export interface BumpClient {
  channels: {
    fetch(id: string): Promise<unknown>;
  };
}

interface DiscordApiErrorLike {
  httpStatus?: number;
  status?: number;
  retryAfter?: number;
  retry_after?: number;
  message?: string;
}

interface EmbedLike {
  title?: string | null;
  description?: string | null;
}

interface MessageLike {
  content?: string | null;
  embeds?: EmbedLike[];
}

const BASE_RETRY_MS = 15_000;
const MAX_RETRY_MS = 15 * 60_000;
const COOLDOWN_BUFFER_MS = 60_000;

function isSlashCapableChannel(channel: unknown): channel is SlashCapableChannel {
  return (
    typeof channel === "object" &&
    channel !== null &&
    "id" in channel &&
    "sendSlash" in channel &&
    typeof (channel as SlashCapableChannel).sendSlash === "function"
  );
}

export function extractDisboardReply(response: unknown): string | null {
  if (typeof response !== "object" || response === null) return null;
  const msg = response as MessageLike;
  const parts: string[] = [];

  if (typeof msg.content === "string" && msg.content.trim() !== "") {
    parts.push(msg.content.trim());
  }

  if (Array.isArray(msg.embeds)) {
    for (const embed of msg.embeds) {
      if (embed.title?.trim()) parts.push(embed.title.trim());
      if (embed.description?.trim()) parts.push(embed.description.trim());
    }
  }

  return parts.length > 0 ? parts.join(" — ") : null;
}

export function parseDisboardCooldownMinutes(replyText: string): number | null {
  const match = replyText.match(/please wait another\s+(\d+)\s+minute/i);
  if (!match?.[1]) return null;
  const minutes = Number(match[1]);
  return Number.isFinite(minutes) && minutes > 0 ? minutes : null;
}

function extractRateLimitMs(error: unknown): number | null {
  if (typeof error !== "object" || error === null) return null;
  const err = error as DiscordApiErrorLike;
  const status = err.httpStatus ?? err.status;
  if (status !== 429) return null;

  const retryAfter = err.retryAfter ?? err.retry_after;
  if (typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0) {
    // discord.js-selfbot-v13 may report retryAfter in ms or seconds depending on source
    return retryAfter > 1000 ? retryAfter : Math.round(retryAfter * 1000);
  }
  return BASE_RETRY_MS;
}

export interface RunOnceResult {
  succeeded: number;
  failed: number;
  cooldownDelayMs?: number;
  retryDelayMs?: number;
}

export class BumpRunner {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private consecutiveFailures = 0;

  constructor(
    private readonly client: BumpClient,
    private readonly config: AppConfig,
    private readonly logger: Logger,
    private readonly rng: () => number = Math.random,
  ) {}

  start(): void {
    this.stopped = false;
    this.logger.info("Starting autobump scheduler", {
      channels: this.config.channelIds,
      disboardBotId: this.config.disboardBotId,
    });
    this.scheduleNext(0);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.logger.info("Autobump scheduler stopped");
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopped) return;
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      void this.tick();
    }, delayMs);
  }

  async runOnce(): Promise<RunOnceResult> {
    let succeeded = 0;
    let failed = 0;
    let cooldownDelayMs: number | undefined;
    let rateLimitMs: number | undefined;

    for (const channelId of this.config.channelIds) {
      if (this.stopped) break;

      try {
        const channel = await this.client.channels.fetch(channelId);
        if (!isSlashCapableChannel(channel)) {
          this.logger.error("Target channel is missing or does not support slash commands", {
            channelId,
          });
          failed += 1;
          continue;
        }

        const response = await channel.sendSlash(this.config.disboardBotId, "bump");
        const reply = extractDisboardReply(response);
        const waitMinutes = reply ? parseDisboardCooldownMinutes(reply) : null;

        if (waitMinutes !== null) {
          const waitMs = waitMinutes * 60_000 + COOLDOWN_BUFFER_MS;
          cooldownDelayMs = Math.max(cooldownDelayMs ?? 0, waitMs);
          this.logger.warn("Disboard bump is on cooldown", {
            channelId,
            channelName: channel.name,
            waitMinutes,
            reply,
          });

          await sendWebhookNotification(
            this.config.webhookUrl,
            {
              title: "Disboard Bump On Cooldown",
              description: `Disboard reported a cooldown in <#${channelId}> (${waitMinutes}m remaining).`,
              color: WEBHOOK_COLORS.INFO,
              fields: reply ? [{ name: "Disboard Reply", value: reply.slice(0, 1024) }] : [],
            },
            this.logger,
          );
          continue;
        }

        succeeded += 1;
        this.logger.info("Bump command sent successfully", {
          channelId,
          channelName: channel.name,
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
      } catch (error) {
        failed += 1;
        const rlMs = extractRateLimitMs(error);
        if (rlMs !== null) {
          rateLimitMs = Math.max(rateLimitMs ?? 0, rlMs);
          this.logger.warn("Rate limited while sending /bump", {
            channelId,
            retryAfterMs: rlMs,
          });
        } else {
          const message = error instanceof Error ? error.message : String(error);
          this.logger.error("Error executing /bump command", {
            channelId,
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
        }
      }
    }

    return { succeeded, failed, cooldownDelayMs, retryDelayMs: rateLimitMs };
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;

    const result = await this.runOnce();
    if (this.stopped) return;

    if (result.succeeded > 0) {
      this.consecutiveFailures = 0;
      const nextDelayMs = calculateCooldownMs(this.config, this.rng);
      this.logger.info(`Next bump scheduled in ${formatDuration(nextDelayMs)}`, {
        nextDelayMs,
      });
      this.scheduleNext(nextDelayMs);
      return;
    }

    if (result.cooldownDelayMs !== undefined) {
      this.consecutiveFailures = 0;
      this.logger.info(
        `Rescheduling after Disboard cooldown in ${formatDuration(result.cooldownDelayMs)}`,
        {
          nextDelayMs: result.cooldownDelayMs,
        },
      );
      this.scheduleNext(result.cooldownDelayMs);
      return;
    }

    this.consecutiveFailures += 1;
    const backoffMs =
      result.retryDelayMs ??
      Math.min(BASE_RETRY_MS * 2 ** (this.consecutiveFailures - 1), MAX_RETRY_MS);
    this.logger.warn(`All bump attempts failed; retrying in ${formatDuration(backoffMs)}`, {
      consecutiveFailures: this.consecutiveFailures,
      retryDelayMs: backoffMs,
    });
    this.scheduleNext(backoffMs);
  }
}
