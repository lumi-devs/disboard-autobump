import { describe, expect, mock, test } from "bun:test";
import type { APIMessage } from "discord-api-types/v10";
import {
  BumpRunner,
  type BumpTransport,
  extractDisboardReply,
  parseDisboardCooldownMinutes,
} from "../src/bumper";
import type { AppConfig } from "../src/config";
import { DiscordRateLimitError } from "../src/discord";
import type { Logger } from "../src/logger";

function createTestLogger(): Logger {
  return {
    debug: mock(() => {}),
    info: mock(() => {}),
    warn: mock(() => {}),
    error: mock(() => {}),
  };
}

const baseConfig: AppConfig = {
  token: "test-token",
  channelIds: ["1267037237242232832"],
  cooldownMinHours: 2,
  cooldownMaxHours: 5,
  disboardBotId: "302050872383242240",
  logLevel: "info",
  status: "invisible",
};

describe("Disboard reply helpers", () => {
  test("extractDisboardReply strips Disboard Pro promo text", () => {
    const reply = extractDisboardReply({
      id: "1",
      channel_id: "1267037237242232832",
      content: "",
      embeds: [
        {
          title: "DISBOARD: The Public Server List",
          description:
            "Please wait another 104 minutes until the server can be bumped\n\n**Bump sooner with DISBOARD Pro.**\nWith DISBOARD Pro applied to this server, you could bump again in 14 min.",
        },
      ],
    } as APIMessage);
    expect(reply).toBe("Please wait another 104 minutes until the server can be bumped");
  });

  test("parseDisboardCooldownMinutes extracts remaining minutes", () => {
    expect(
      parseDisboardCooldownMinutes(
        "Please wait another 104 minutes until the server can be bumped",
      ),
    ).toBe(104);
    expect(parseDisboardCooldownMinutes("Bump done!")).toBeNull();
  });
});

describe("BumpRunner", () => {
  test("triggers /bump via transport and schedules next cooldown", async () => {
    const triggerBump = mock(async () => ({
      channelName: "bump",
      reply: {
        id: "1",
        channel_id: "1267037237242232832",
        embeds: [{ description: "Bump done!" }],
      } as APIMessage,
    }));
    const transport: BumpTransport = {
      isConnected: () => true,
      triggerBump,
    };

    const logger = createTestLogger();
    const runner = new BumpRunner(transport, baseConfig, logger, () => 0.5);
    const result = await runner.bumpChannel("1267037237242232832");

    expect(result.status).toBe("success");
    expect(result.reply).toBe("Bump done!");
    expect(triggerBump).toHaveBeenCalledWith("1267037237242232832", "302050872383242240");
    expect(logger.info).toHaveBeenCalled();
  });

  test("detects Disboard cooldown reply and schedules waitMinutes + 1m", async () => {
    const logger = createTestLogger();
    const transport: BumpTransport = {
      isConnected: () => true,
      triggerBump: async () => ({
        channelName: "bump",
        reply: {
          id: "1",
          channel_id: "1267037237242232832",
          embeds: [
            {
              title: "DISBOARD: The Public Server List",
              description: "Please wait another 104 minutes until the server can be bumped",
            },
          ],
        } as APIMessage,
      }),
    };

    const runner = new BumpRunner(transport, baseConfig, logger);
    const result = await runner.bumpChannel("1267037237242232832");

    expect(result.status).toBe("cooldown");
    expect(result.waitMinutes).toBe(104);
    expect(result.nextDelayMs).toBe(105 * 60_000);
    expect(logger.warn).toHaveBeenCalled();
  });

  test("pauses when Gateway transport is disconnected", async () => {
    const transport: BumpTransport = {
      isConnected: () => false,
      triggerBump: mock(async () => ({ reply: null })),
    };

    const runner = new BumpRunner(transport, baseConfig, createTestLogger());
    const result = await runner.bumpChannel("1267037237242232832");

    expect(result.status).toBe("paused");
  });

  test("uses retryAfterMs on DiscordRateLimitError", async () => {
    const transport: BumpTransport = {
      isConnected: () => true,
      triggerBump: async () => {
        throw new DiscordRateLimitError(12_000);
      },
    };

    const runner = new BumpRunner(transport, baseConfig, createTestLogger());
    const result = await runner.bumpChannel("1267037237242232832");

    expect(result.status).toBe("error");
    expect(result.nextDelayMs).toBe(12_000);
  });
});
