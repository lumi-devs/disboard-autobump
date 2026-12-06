import { describe, expect, mock, test } from "bun:test";
import type { APIMessage } from "discord-api-types/v10";
import {
  BumpRunner,
  type BumpTransport,
  extractDisboardReply,
  parseDisboardCooldownMinutes,
} from "../src/bumper";
import type { AppConfig } from "../src/config";
import { DiscordGatewayDisconnectedError, DiscordRateLimitError } from "../src/discord";
import type { Logger } from "../src/logger";

const CHANNEL_A = "1267037237242232832";
const CHANNEL_B = "987654321098765432";

function createTestLogger(): Logger {
  return {
    debug: mock(() => {}),
    info: mock(() => {}),
    warn: mock(() => {}),
    error: mock(() => {}),
  };
}

function makeMessage(partial: Partial<APIMessage>): APIMessage {
  return {
    id: "1",
    channel_id: CHANNEL_A,
    content: "",
    ...partial,
  } as APIMessage;
}

const baseConfig: AppConfig = {
  token: "test-token",
  channelIds: [CHANNEL_A],
  cooldownMinHours: 2,
  cooldownMaxHours: 5,
  disboardBotId: "302050872383242240",
  logLevel: "info",
  status: "invisible",
};

describe("Disboard reply helpers", () => {
  test("extractDisboardReply returns null for null or empty messages", () => {
    expect(extractDisboardReply(null)).toBeNull();
    expect(extractDisboardReply(makeMessage({ content: "   ", embeds: [] }))).toBeNull();
  });

  test("extractDisboardReply strips Disboard Pro promo text", () => {
    const reply = extractDisboardReply(
      makeMessage({
        embeds: [
          {
            title: "DISBOARD: The Public Server List",
            description:
              "Please wait another 104 minutes until the server can be bumped\n\n**Bump sooner with DISBOARD Pro.**\nWith DISBOARD Pro applied to this server, you could bump again in 14 min.",
          },
        ],
      }),
    );

    expect(reply).toBe("Please wait another 104 minutes until the server can be bumped");
  });

  test("extractDisboardReply joins content, embed description, and title fallback", () => {
    const reply = extractDisboardReply(
      makeMessage({
        content: "Notice\n\n**Bump sooner with DISBOARD Pro.**",
        embeds: [{ title: "Fallback Title" }, { description: "Bump done!" }],
      }),
    );

    expect(reply).toBe("Notice — Fallback Title — Bump done!");
  });

  test("parseDisboardCooldownMinutes extracts positive minutes case-insensitively", () => {
    expect(
      parseDisboardCooldownMinutes(
        "Please wait another 104 minutes until the server can be bumped",
      ),
    ).toBe(104);
    expect(parseDisboardCooldownMinutes("please wait another 1 minute")).toBe(1);
    expect(parseDisboardCooldownMinutes("please wait another 0 minutes")).toBeNull();
    expect(parseDisboardCooldownMinutes("Bump done!")).toBeNull();
  });
});

describe("BumpRunner", () => {
  test("triggers /bump via transport and schedules next cooldown", async () => {
    const triggerBump = mock(async () => ({
      channelName: "bump",
      reply: makeMessage({ embeds: [{ description: "Bump done!" }] }),
    }));
    const transport: BumpTransport = {
      isConnected: () => true,
      triggerBump,
    };

    const logger = createTestLogger();
    const runner = new BumpRunner(transport, baseConfig, logger, () => 0.5);
    const result = await runner.bumpChannel(CHANNEL_A);

    expect(result.status).toBe("success");
    expect(result.reply).toBe("Bump done!");
    expect(result.nextDelayMs).toBe(3.5 * 3_600_000);
    expect(triggerBump).toHaveBeenCalledWith(CHANNEL_A, baseConfig.disboardBotId);
    expect(logger.info).toHaveBeenCalled();
  });

  test("detects Disboard cooldown reply and schedules waitMinutes + 1m", async () => {
    const logger = createTestLogger();
    const transport: BumpTransport = {
      isConnected: () => true,
      triggerBump: async () => ({
        channelName: "bump",
        reply: makeMessage({
          embeds: [
            {
              title: "DISBOARD: The Public Server List",
              description: "Please wait another 104 minutes until the server can be bumped",
            },
          ],
        }),
      }),
    };

    const runner = new BumpRunner(transport, baseConfig, logger);
    const result = await runner.bumpChannel(CHANNEL_A);

    expect(result.status).toBe("cooldown");
    expect(result.waitMinutes).toBe(104);
    expect(result.nextDelayMs).toBe(105 * 60_000);
    expect(logger.warn).toHaveBeenCalled();
  });

  test("pauses when Gateway transport is disconnected or throws disconnect error", async () => {
    const disconnectedTransport: BumpTransport = {
      isConnected: () => false,
      triggerBump: mock(async () => ({ reply: null })),
    };

    const runner1 = new BumpRunner(disconnectedTransport, baseConfig, createTestLogger());
    expect(await runner1.bumpChannel(CHANNEL_A)).toEqual({ status: "paused" });
    expect(disconnectedTransport.triggerBump).not.toHaveBeenCalled();

    const logger = createTestLogger();
    const throwingTransport: BumpTransport = {
      isConnected: () => true,
      triggerBump: async () => {
        throw new DiscordGatewayDisconnectedError();
      },
    };

    const runner2 = new BumpRunner(throwingTransport, baseConfig, logger);
    expect(await runner2.bumpChannel(CHANNEL_A)).toEqual({ status: "paused" });
    expect(logger.error).not.toHaveBeenCalled();
  });

  test("uses retryAfterMs on DiscordRateLimitError", async () => {
    const transport: BumpTransport = {
      isConnected: () => true,
      triggerBump: async () => {
        throw new DiscordRateLimitError(12_000);
      },
    };

    const runner = new BumpRunner(transport, baseConfig, createTestLogger());
    const result = await runner.bumpChannel(CHANNEL_A);

    expect(result.status).toBe("error");
    expect(result.nextDelayMs).toBe(12_000);
  });

  test("returns error for unknown channel ID", async () => {
    const transport: BumpTransport = {
      isConnected: () => true,
      triggerBump: mock(async () => ({ reply: null })),
    };

    const runner = new BumpRunner(transport, baseConfig, createTestLogger());
    const result = await runner.bumpChannel(CHANNEL_B);

    expect(result).toEqual({ status: "error", nextDelayMs: 15_000 });
    expect(transport.triggerBump).not.toHaveBeenCalled();
  });

  test("applies per-channel exponential backoff with cap and resets on success", async () => {
    let failChannelA = true;
    const transport: BumpTransport = {
      isConnected: () => true,
      triggerBump: async (channelId) => {
        if (channelId === CHANNEL_A && failChannelA) {
          throw new Error("boom");
        }
        return { reply: makeMessage({ content: "Bump done!" }) };
      },
    };

    const multiConfig: AppConfig = {
      ...baseConfig,
      channelIds: [CHANNEL_A, CHANNEL_B],
    };
    const runner = new BumpRunner(transport, multiConfig, createTestLogger(), () => 0);

    // Channel A fails with 15s -> 30s -> 60s -> ... -> capped at 15m (900_000ms)
    expect((await runner.bumpChannel(CHANNEL_A)).nextDelayMs).toBe(15_000);
    expect((await runner.bumpChannel(CHANNEL_A)).nextDelayMs).toBe(30_000);
    expect((await runner.bumpChannel(CHANNEL_A)).nextDelayMs).toBe(60_000);

    // Channel B remains unaffected and succeeds independently
    expect((await runner.bumpChannel(CHANNEL_B)).status).toBe("success");

    // Drive Channel A to the 15-minute cap
    for (let i = 0; i < 6; i++) {
      await runner.bumpChannel(CHANNEL_A);
    }
    expect((await runner.bumpChannel(CHANNEL_A)).nextDelayMs).toBe(15 * 60_000);

    // Recovery resets Channel A's failure counter back to 15s on a later failure
    failChannelA = false;
    expect((await runner.bumpChannel(CHANNEL_A)).status).toBe("success");
    failChannelA = true;
    expect((await runner.bumpChannel(CHANNEL_A)).nextDelayMs).toBe(15_000);
  });

  test("start schedules all configured channels and stop prevents resume", async () => {
    const bumpedChannels: string[] = [];
    const transport: BumpTransport = {
      isConnected: () => true,
      triggerBump: async (channelId) => {
        bumpedChannels.push(channelId);
        return { reply: makeMessage({ content: "Bump done!" }) };
      },
    };

    const multiConfig: AppConfig = {
      ...baseConfig,
      channelIds: [CHANNEL_A, CHANNEL_B],
    };
    const runner = new BumpRunner(transport, multiConfig, createTestLogger());

    runner.start();
    await Bun.sleep(10);
    runner.stop();

    expect(bumpedChannels.sort()).toEqual([CHANNEL_A, CHANNEL_B].sort());

    // Calling resume after stop must not re-enable scheduling
    runner.resume();
    await Bun.sleep(10);
    expect(bumpedChannels).toHaveLength(2);
  });

  test("pause cancels pending immediate ticks", async () => {
    const triggerBump = mock(async () => ({
      reply: makeMessage({ content: "Bump done!" }),
    }));
    const transport: BumpTransport = {
      isConnected: () => true,
      triggerBump,
    };

    const runner = new BumpRunner(transport, baseConfig, createTestLogger());
    runner.start();
    runner.pause();
    await Bun.sleep(10);
    runner.stop();

    expect(triggerBump).not.toHaveBeenCalled();
  });
});
