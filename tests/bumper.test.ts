import { describe, expect, mock, test } from "bun:test";
import { type BumpClient, BumpRunner } from "../src/bumper";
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

describe("BumpRunner", () => {
  test("sends /bump slash command to Disboard bot on valid channel", async () => {
    const sendSlash = mock(async () => ({}));
    const client: BumpClient = {
      channels: {
        fetch: mock(async () => ({
          id: "1267037237242232832",
          name: "bump",
          sendSlash,
        })),
      },
    };

    const runner = new BumpRunner(client, baseConfig, createTestLogger());
    const result = await runner.runOnce();

    expect(result.succeeded).toBe(1);
    expect(result.failed).toBe(0);
    expect(sendSlash).toHaveBeenCalledWith("302050872383242240", "bump");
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
