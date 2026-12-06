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

export interface ChannelBumpResult {
  status: "success" | "cooldown" | "paused" | "error";
  nextDelayMs?: number;
  waitMinutes?: number;
  reply?: string | null;
}

type RunnerState = "running" | "paused" | "stopped";

interface ChannelState {
  timer: ReturnType<typeof setTimeout> | null;
  nextBumpAt: number | null;
  consecutiveFailures: number;
  isRunning: boolean;
}

const BASE_RETRY_MS = 15_000;
const MAX_RETRY_MS = 15 * 60_000;
const COOLDOWN_BUFFER_MS = 60_000;
const RESUME_MIN_DELAY_MS = 2_000;

function stripDisboardPromo(text: string): string {
  return text.split(/\n\s*\*\*Bump sooner with DISBOARD Pro\./i)[0]?.trim() ?? text.trim();
}

export function extractDisboardReply(message: APIMessage | null): string | null {
  if (!message) return null;

  const parts: string[] = [];
  if (message.content?.trim()) parts.push(stripDisboardPromo(message.content));

  for (const embed of message.embeds ?? []) {
    const text = embed.description?.trim()
      ? stripDisboardPromo(embed.description)
      : embed.title?.trim();
    if (text) parts.push(text);
  }

  return parts.filter(Boolean).join(" — ") || null;
}

export function parseDisboardCooldownMinutes(replyText: string): number | null {
  const match = replyText.match(/please wait another\s+(\d+)\s+minute/i);
  if (!match?.[1]) return null;
  const minutes = Number(match[1]);
  return Number.isFinite(minutes) && minutes > 0 ? minutes : null;
}

export class BumpRunner {
  private readonly channels = new Map<string, ChannelState>();
  private state: RunnerState = "stopped";

  constructor(
    private readonly transport: BumpTransport,
    private readonly config: AppConfig,
    private readonly logger: Logger,
    private readonly rng: () => number = Math.random,
  ) {
    for (const channelId of config.channelIds) {
      this.channels.set(channelId, {
        timer: null,
        nextBumpAt: null,
        consecutiveFailures: 0,
        isRunning: false,
      });
    }
  }

  start(): void {
    this.state = "running";
    this.logger.info("Starting per-channel autobump scheduler", {
      channels: this.config.channelIds,
      disboardBotId: this.config.disboardBotId,
    });
    for (const channelId of this.config.channelIds) {
      this.scheduleChannel(channelId, 0);
    }
  }

  pause(): void {
    if (this.state !== "running") return;
    this.state = "paused";
    this.clearAllTimers();
    this.logger.warn("Paused bump timers while Discord Gateway is disconnected");
  }

  resume(): void {
    if (this.state !== "paused") return;
    this.state = "running";
    this.logger.info("Resuming per-channel bump timers after Gateway reconnect");

    const now = Date.now();
    for (const [channelId, channel] of this.channels) {
      const remainingMs = channel.nextBumpAt
        ? Math.max(RESUME_MIN_DELAY_MS, channel.nextBumpAt - now)
        : RESUME_MIN_DELAY_MS;
      this.scheduleChannel(channelId, remainingMs);
    }
  }

  stop(): void {
    this.state = "stopped";
    this.clearAllTimers();
    this.logger.info("Autobump scheduler stopped");
  }

  async bumpChannel(channelId: string): Promise<ChannelBumpResult> {
    const state = this.channels.get(channelId);
    if (!state) return { status: "error", nextDelayMs: BASE_RETRY_MS };
    if (!this.transport.isConnected()) return { status: "paused" };

    try {
      const { channelName, reply: rawReply } = await this.transport.triggerBump(
        channelId,
        this.config.disboardBotId,
      );
      state.consecutiveFailures = 0;

      const reply = extractDisboardReply(rawReply);
      const waitMinutes = reply ? parseDisboardCooldownMinutes(reply) : null;

      if (waitMinutes !== null) {
        const nextDelayMs = waitMinutes * 60_000 + COOLDOWN_BUFFER_MS;
        this.logger.warn("Disboard bump is on cooldown", {
          channelId,
          channelName,
          waitMinutes,
          reply,
        });
        await this.notify(
          "Disboard Bump On Cooldown",
          `Disboard reported a cooldown in <#${channelId}> (${waitMinutes}m remaining).`,
          WEBHOOK_COLORS.INFO,
        );
        return { status: "cooldown", nextDelayMs, waitMinutes, reply };
      }

      const nextDelayMs = calculateCooldownMs(this.config, this.rng);
      this.logger.info("Bump command sent successfully", { channelId, channelName });
      await this.notify(
        "Disboard Bump Sent",
        `Triggered \`/bump\` in <#${channelId}>.`,
        WEBHOOK_COLORS.SUCCESS,
      );
      return { status: "success", nextDelayMs, reply };
    } catch (error) {
      return this.handleBumpError(channelId, state, error);
    }
  }

  private clearAllTimers(): void {
    for (const state of this.channels.values()) {
      if (!state.timer) continue;
      clearTimeout(state.timer);
      state.timer = null;
    }
  }

  private scheduleChannel(channelId: string, delayMs: number): void {
    if (this.state !== "running") return;
    const channel = this.channels.get(channelId);
    if (!channel) return;
    if (channel.timer) clearTimeout(channel.timer);

    channel.nextBumpAt = Date.now() + delayMs;
    channel.timer = setTimeout(() => void this.tickChannel(channelId), delayMs);
  }

  private notify(title: string, description: string, color: number): Promise<void> {
    return sendWebhookNotification(
      this.config.webhookUrl,
      { title, description, color },
      this.logger,
    );
  }

  private async handleBumpError(
    channelId: string,
    state: ChannelState,
    error: unknown,
  ): Promise<ChannelBumpResult> {
    if (error instanceof DiscordGatewayDisconnectedError) return { status: "paused" };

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
    await this.notify(
      "Disboard Bump Failed",
      `Failed to trigger \`/bump\` in <#${channelId}>: ${message}`,
      WEBHOOK_COLORS.ERROR,
    );
    return { status: "error", nextDelayMs: backoffMs };
  }

  private async tickChannel(channelId: string): Promise<void> {
    if (this.state !== "running") return;
    const channel = this.channels.get(channelId);
    if (!channel || channel.isRunning) return;

    channel.isRunning = true;
    try {
      const result = await this.bumpChannel(channelId);
      if (this.state !== "running" || result.status === "paused") return;

      const delayMs = result.nextDelayMs ?? BASE_RETRY_MS;
      this.logger.info(`Next bump for channel ${channelId} in ${formatDuration(delayMs)}`, {
        channelId,
        nextDelayMs: delayMs,
      });
      this.scheduleChannel(channelId, delayMs);
    } finally {
      channel.isRunning = false;
    }
  }
}
