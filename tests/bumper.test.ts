import { describe, expect, it, mock } from "bun:test";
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
  describe("extractDisboardReply", () => {
    it("should return null when message is null", () => {
      expect(extractDisboardReply(null)).toBeNull();
    });

    it("should return null when message has no text content or embeds", () => {
      expect(extractDisboardReply(makeMessage({ content: "   ", embeds: [] }))).toBeNull();
    });

    it("should strip Disboard Pro promo text when present in embed description", () => {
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

    it("should join content, embed description, and title fallback when multiple parts exist", () => {
      const reply = extractDisboardReply(
        makeMessage({
          content: "Notice\n\n**Bump sooner with DISBOARD Pro.**",
          embeds: [{ title: "Fallback Title" }, { description: "Bump done!" }],
        }),
      );

      expect(reply).toBe("Notice — Fallback Title — Bump done!");
    });
  });

  describe("parseDisboardCooldownMinutes", () => {
    it("should extract positive minutes case-insensitively when cooldown text matches", () => {
      expect(
        parseDisboardCooldownMinutes(
          "Please wait another 104 minutes until the server can be bumped",
        ),
      ).toBe(104);
      expect(parseDisboardCooldownMinutes("please wait another 1 minute")).toBe(1);
    });

    it("should return null when cooldown text is absent or zero minutes", () => {
      expect(parseDisboardCooldownMinutes("please wait another 0 minutes")).toBeNull();
      expect(parseDisboardCooldownMinutes("Bump done!")).toBeNull();
    });
  });
});

describe("BumpRunner", () => {
  it("should trigger /bump and return next cooldown when transport succeeds", async () => {
    const triggerBump = mock(async () => ({
      channelName: "bump",
      reply: makeMessage({ embeds: [{ description: "Bump done!" }] }),
    }));
    const transport: BumpTransport = { isConnected: () => true, triggerBump };
    const logger = createTestLogger();
    const runner = new BumpRunner(transport, baseConfig, logger, () => 0.5);

    const result = await runner.bumpChannel(CHANNEL_A);

    expect(result.status).toBe("success");
    expect(result.reply).toBe("Bump done!");
    expect(result.nextDelayMs).toBe(3.5 * 3_600_000);
    expect(triggerBump).toHaveBeenCalledWith(CHANNEL_A, baseConfig.disboardBotId);
    expect(logger.info).toHaveBeenCalled();
  });

  it("should return cooldown with waitMinutes + 1m when Disboard reports cooldown", async () => {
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

  it("should return paused without calling transport when Gateway is disconnected", async () => {
    const triggerBump = mock(async () => ({ reply: null }));
    const transport: BumpTransport = { isConnected: () => false, triggerBump };
    const runner = new BumpRunner(transport, baseConfig, createTestLogger());

    const result = await runner.bumpChannel(CHANNEL_A);

    expect(result).toEqual({ status: "paused" });
    expect(triggerBump).not.toHaveBeenCalled();
  });

  it("should return paused without logging error when DiscordGatewayDisconnectedError is thrown", async () => {
    const logger = createTestLogger();
    const transport: BumpTransport = {
      isConnected: () => true,
      triggerBump: async () => {
        throw new DiscordGatewayDisconnectedError();
      },
    };
    const runner = new BumpRunner(transport, baseConfig, logger);

    const result = await runner.bumpChannel(CHANNEL_A);

    expect(result).toEqual({ status: "paused" });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("should use retryAfterMs when DiscordRateLimitError is thrown", async () => {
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

  it("should return error with base retry delay when channel ID is unknown", async () => {
    const triggerBump = mock(async () => ({ reply: null }));
    const transport: BumpTransport = { isConnected: () => true, triggerBump };
    const runner = new BumpRunner(transport, baseConfig, createTestLogger());

    const result = await runner.bumpChannel(CHANNEL_B);

    expect(result).toEqual({ status: "error", nextDelayMs: 15_000 });
    expect(triggerBump).not.toHaveBeenCalled();
  });

  it("should apply exponential backoff up to 15m cap when consecutive bumps fail", async () => {
    const transport: BumpTransport = {
      isConnected: () => true,
      triggerBump: async () => {
        throw new Error("boom");
      },
    };
    const runner = new BumpRunner(transport, baseConfig, createTestLogger(), () => 0);

    const delays: Array<number | undefined> = [];
    for (let i = 0; i < 8; i++) {
      delays.push((await runner.bumpChannel(CHANNEL_A)).nextDelayMs);
    }

    expect(delays).toEqual([15_000, 30_000, 60_000, 120_000, 240_000, 480_000, 900_000, 900_000]);
  });

  it("should reset failure backoff when a bump succeeds after failures", async () => {
    let shouldFail = true;
    const transport: BumpTransport = {
      isConnected: () => true,
      triggerBump: async () => {
        if (shouldFail) throw new Error("boom");
        return { reply: makeMessage({ content: "Bump done!" }) };
      },
    };
    const runner = new BumpRunner(transport, baseConfig, createTestLogger(), () => 0);

    await runner.bumpChannel(CHANNEL_A);
    expect((await runner.bumpChannel(CHANNEL_A)).nextDelayMs).toBe(30_000);

    shouldFail = false;
    expect((await runner.bumpChannel(CHANNEL_A)).status).toBe("success");

    shouldFail = true;
    expect((await runner.bumpChannel(CHANNEL_A)).nextDelayMs).toBe(15_000);
  });

  it("should isolate failure backoff per channel when one channel fails and another succeeds", async () => {
    const transport: BumpTransport = {
      isConnected: () => true,
      triggerBump: async (channelId) => {
        if (channelId === CHANNEL_A) throw new Error("boom");
        return { reply: makeMessage({ content: "Bump done!" }) };
      },
    };
    const multiConfig: AppConfig = { ...baseConfig, channelIds: [CHANNEL_A, CHANNEL_B] };
    const runner = new BumpRunner(transport, multiConfig, createTestLogger(), () => 0);

    expect((await runner.bumpChannel(CHANNEL_A)).nextDelayMs).toBe(15_000);
    expect((await runner.bumpChannel(CHANNEL_A)).nextDelayMs).toBe(30_000);
    expect((await runner.bumpChannel(CHANNEL_B)).status).toBe("success");
  });

  it("should schedule all configured channels on start and ignore resume when stopped", async () => {
    const bumpedChannels: string[] = [];
    const transport: BumpTransport = {
      isConnected: () => true,
      triggerBump: async (channelId) => {
        bumpedChannels.push(channelId);
        return { reply: makeMessage({ content: "Bump done!" }) };
      },
    };
    const multiConfig: AppConfig = { ...baseConfig, channelIds: [CHANNEL_A, CHANNEL_B] };
    const runner = new BumpRunner(transport, multiConfig, createTestLogger());

    try {
      runner.start();
      await Bun.sleep(10);
      runner.stop();

      expect(bumpedChannels.sort()).toEqual([CHANNEL_A, CHANNEL_B].sort());

      runner.resume();
      await Bun.sleep(10);
      expect(bumpedChannels).toHaveLength(2);
    } finally {
      runner.stop();
    }
  });

  it("should cancel pending immediate ticks when paused", async () => {
    const triggerBump = mock(async () => ({
      reply: makeMessage({ content: "Bump done!" }),
    }));
    const transport: BumpTransport = { isConnected: () => true, triggerBump };
    const runner = new BumpRunner(transport, baseConfig, createTestLogger());

    try {
      runner.start();
      runner.pause();
      await Bun.sleep(10);

      expect(triggerBump).not.toHaveBeenCalled();
    } finally {
      runner.stop();
    }
  });

  it("should preserve remaining cooldown when resumed after pause", async () => {
    const triggerBump = mock(async () => ({
      channelName: "bump",
      reply: makeMessage({ embeds: [{ description: "Bump done!" }] }),
    }));
    const transport: BumpTransport = { isConnected: () => true, triggerBump };
    const runner = new BumpRunner(transport, baseConfig, createTestLogger(), () => 0.5);

    try {
      runner.start();
      await Bun.sleep(20);
      expect(triggerBump).toHaveBeenCalledTimes(1);

      runner.pause();
      runner.resume();
      await Bun.sleep(30);
      expect(triggerBump).toHaveBeenCalledTimes(1);
    } finally {
      runner.stop();
    }
  });
});
