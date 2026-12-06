import { describe, expect, mock, test } from "bun:test";
import {
  type BumpClient,
  BumpRunner,
  extractDisboardReply,
  parseDisboardCooldownMinutes,
} from "../src/bumper";
import type { AppConfig } from "../src/config";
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
};

describe("Disboard reply helpers", () => {
  test("extractDisboardReply reads embed title and description", () => {
    const reply = extractDisboardReply({
      content: "",
      embeds: [
        {
          title: "DISBOARD: The Public Server List",
          description: "Please wait another 104 minutes until the server can be bumped",
        },
      ],
    });
    expect(reply).toBe(
      "DISBOARD: The Public Server List — Please wait another 104 minutes until the server can be bumped",
    );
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
  test("sends /bump slash command to Disboard bot on valid channel and logs reply", async () => {
    const sendSlash = mock(async () => ({
      embeds: [{ title: "DISBOARD", description: "Bump done!" }],
    }));
    const client: BumpClient = {
      channels: {
        fetch: mock(async () => ({
          id: "1267037237242232832",
          name: "bump",
          sendSlash,
        })),
      },
    };

    const logger = createTestLogger();
    const runner = new BumpRunner(client, baseConfig, logger);
    const result = await runner.runOnce();

    expect(result.succeeded).toBe(1);
    expect(result.failed).toBe(0);
    expect(sendSlash).toHaveBeenCalledWith("302050872383242240", "bump");
    expect(logger.info).toHaveBeenCalled();
  });

  test("detects ephemeral Disboard cooldown reply and sets cooldownDelayMs", async () => {
    const logger = createTestLogger();
    const client: BumpClient = {
      channels: {
        fetch: mock(async () => ({
          id: "1267037237242232832",
          name: "bump",
          sendSlash: async () => ({
            embeds: [
              {
                title: "DISBOARD: The Public Server List",
                description: "Please wait another 104 minutes until the server can be bumped",
              },
            ],
          }),
        })),
      },
    };

    const runner = new BumpRunner(client, baseConfig, logger);
    const result = await runner.runOnce();

    expect(result.succeeded).toBe(0);
    expect(result.failed).toBe(0);
    expect(result.cooldownDelayMs).toBe(105 * 60_000);
    expect(logger.warn).toHaveBeenCalled();
  });

  test("records failure when channel does not support slash commands", async () => {
    const client: BumpClient = {
      channels: {
        fetch: mock(async () => null),
      },
    };

    const runner = new BumpRunner(client, baseConfig, createTestLogger());
    const result = await runner.runOnce();

    expect(result.succeeded).toBe(0);
    expect(result.failed).toBe(1);
  });

  test("extracts retryDelayMs on HTTP 429 rate limit", async () => {
    const client: BumpClient = {
      channels: {
        fetch: mock(async () => ({
          id: "1267037237242232832",
          sendSlash: async () => {
            throw { status: 429, retryAfter: 12 };
          },
        })),
      },
    };

    const runner = new BumpRunner(client, baseConfig, createTestLogger());
    const result = await runner.runOnce();

    expect(result.succeeded).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.retryDelayMs).toBe(12_000);
  });
});
