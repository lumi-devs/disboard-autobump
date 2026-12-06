import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_DISBOARD_BOT_ID, loadConfig } from "../src/config";

const tempDirs: string[] = [];

function makeTempConfig(content: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "disboard-autobump-test-"));
  tempDirs.push(dir);
  const filePath = join(dir, "config.json");
  writeFileSync(filePath, JSON.stringify(content), "utf-8");
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("loadConfig", () => {
  test("loads valid configuration from environment variables", () => {
    const config = loadConfig({
      configPath: "/nonexistent/config.json",
      env: {
        DISCORD_TOKEN: "valid.test.token",
        CHANNEL_IDS: "1267037237242232832",
        COOLDOWN_MIN: "2",
        COOLDOWN_MAX: "4",
        LOG_LEVEL: "debug",
      },
    });

    expect(config.token).toBe("valid.test.token");
    expect(config.channelIds).toEqual(["1267037237242232832"]);
    expect(config.cooldownMinHours).toBe(2);
    expect(config.cooldownMaxHours).toBe(4);
    expect(config.disboardBotId).toBe(DEFAULT_DISBOARD_BOT_ID);
    expect(config.logLevel).toBe("debug");
    expect(config.status).toBe("invisible");
  });

  test("normalizes offline status to invisible and reads customStatus", () => {
    const config = loadConfig({
      configPath: "/nonexistent/config.json",
      env: {
        DISCORD_TOKEN: "valid.test.token",
        CHANNEL_IDS: "1267037237242232832",
        STATUS: "offline",
        CUSTOM_STATUS: "chilling",
      },
    });

    expect(config.status).toBe("invisible");
    expect(config.customStatus).toBe("chilling");
  });

  test("supports comma-separated CHANNEL_IDS and env overrides over config file", () => {
    const configPath = makeTempConfig({
      token: "file.token",
      channel_ids: ["111111111111111111"],
      cooldown_min: 1,
      cooldown_max: 2,
    });

    const config = loadConfig({
      configPath,
      env: {
        DISCORD_TOKEN: "env.token",
        CHANNEL_IDS: "1267037237242232832, 987654321098765432",
      },
    });

    expect(config.token).toBe("env.token");
    expect(config.channelIds).toEqual(["1267037237242232832", "987654321098765432"]);
    expect(config.cooldownMinHours).toBe(1);
    expect(config.cooldownMaxHours).toBe(2);
  });

  test("rejects placeholder token", () => {
    expect(() =>
      loadConfig({
        configPath: "/nonexistent/config.json",
        env: {
          DISCORD_TOKEN: "PUT YOUR TOKEN HERE",
          CHANNEL_IDS: "1267037237242232832",
        },
      }),
    ).toThrow();
  });

  test("rejects invalid channel snowflake", () => {
    expect(() =>
      loadConfig({
        configPath: "/nonexistent/config.json",
        env: {
          DISCORD_TOKEN: "valid.test.token",
          CHANNEL_IDS: "not-a-snowflake",
        },
      }),
    ).toThrow();
  });

  test("rejects cooldown_min greater than cooldown_max", () => {
    expect(() =>
      loadConfig({
        configPath: "/nonexistent/config.json",
        env: {
          DISCORD_TOKEN: "valid.test.token",
          CHANNEL_IDS: "1267037237242232832",
          COOLDOWN_MIN: "5",
          COOLDOWN_MAX: "2",
        },
      }),
    ).toThrow();
  });
});
