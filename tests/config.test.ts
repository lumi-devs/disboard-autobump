import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_DISBOARD_BOT_ID, loadConfig } from "../src/config";

const VALID_TOKEN = "valid.test.token";
const CHANNEL_A = "1267037237242232832";
const CHANNEL_B = "987654321098765432";
const NONEXISTENT_CONFIG = "/nonexistent/config.json";

const tempDirs: string[] = [];

function makeTempConfig(content: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "disboard-autobump-test-"));
  tempDirs.push(dir);
  const filePath = join(dir, "config.json");
  writeFileSync(filePath, JSON.stringify(content), "utf-8");
  return filePath;
}

function loadFromEnv(env: Record<string, string | undefined>, configPath = NONEXISTENT_CONFIG) {
  return loadConfig({ configPath, env });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("loadConfig", () => {
  describe("environment and file loading", () => {
    it("should load valid configuration with defaults when only required env vars are set", () => {
      const config = loadFromEnv({
        DISCORD_TOKEN: VALID_TOKEN,
        CHANNEL_IDS: CHANNEL_A,
        LOG_LEVEL: "debug",
      });

      expect(config.token).toBe(VALID_TOKEN);
      expect(config.channelIds).toEqual([CHANNEL_A]);
      expect(config.cooldownMinHours).toBe(2);
      expect(config.cooldownMaxHours).toBe(5);
      expect(config.cooldownHours).toBeUndefined();
      expect(config.disboardBotId).toBe(DEFAULT_DISBOARD_BOT_ID);
      expect(config.logLevel).toBe("debug");
      expect(config.status).toBe("invisible");
      expect(config.webhookUrl).toBeUndefined();
      expect(config.customStatus).toBeUndefined();
    });

    it("should map offline status to invisible and trim customStatus when set", () => {
      const config = loadFromEnv({
        DISCORD_TOKEN: VALID_TOKEN,
        CHANNEL_IDS: CHANNEL_A,
        STATUS: "offline",
        CUSTOM_STATUS: "  chilling  ",
      });

      expect(config.status).toBe("invisible");
      expect(config.customStatus).toBe("chilling");
    });

    it("should normalize uppercase status and drop blank customStatus when whitespace-only", () => {
      const config = loadFromEnv({
        DISCORD_TOKEN: VALID_TOKEN,
        CHANNEL_IDS: CHANNEL_A,
        STATUS: "ONLINE",
        CUSTOM_STATUS: "   ",
      });

      expect(config.status).toBe("online");
      expect(config.customStatus).toBeUndefined();
    });

    it("should override config file values when env vars are provided", () => {
      const configPath = makeTempConfig({
        token: "file.token",
        channel_ids: ["111111111111111111"],
        cooldown_min: 1,
        cooldown_max: 2,
      });

      const config = loadFromEnv(
        {
          DISCORD_TOKEN: "env.token",
          CHANNEL_IDS: `${CHANNEL_A}, ${CHANNEL_B}`,
        },
        configPath,
      );

      expect(config.token).toBe("env.token");
      expect(config.channelIds).toEqual([CHANNEL_A, CHANNEL_B]);
      expect(config.cooldownMinHours).toBe(1);
      expect(config.cooldownMaxHours).toBe(2);
    });

    it("should load config file from CONFIG_PATH when env var is set", () => {
      const configPath = makeTempConfig({
        token: VALID_TOKEN,
        channel_ids: [CHANNEL_A, CHANNEL_B],
        webhook_url: "https://discord.com/api/webhooks/123/abc",
      });

      const config = loadConfig({
        env: { CONFIG_PATH: configPath },
      });

      expect(config.channelIds).toEqual([CHANNEL_A, CHANNEL_B]);
      expect(config.webhookUrl).toBe("https://discord.com/api/webhooks/123/abc");
    });
  });

  describe("cooldown resolution", () => {
    it("should mirror COOLDOWN_MIN to cooldownMaxHours when only min is provided", () => {
      const config = loadFromEnv({
        DISCORD_TOKEN: VALID_TOKEN,
        CHANNEL_IDS: CHANNEL_A,
        COOLDOWN_MIN: "3",
      });

      expect(config.cooldownMinHours).toBe(3);
      expect(config.cooldownMaxHours).toBe(3);
    });

    it("should mirror COOLDOWN_MAX to cooldownMinHours when only max is provided", () => {
      const config = loadFromEnv({
        DISCORD_TOKEN: VALID_TOKEN,
        CHANNEL_IDS: CHANNEL_A,
        COOLDOWN_MAX: "4",
      });

      expect(config.cooldownMinHours).toBe(4);
      expect(config.cooldownMaxHours).toBe(4);
    });

    it("should use fixed cooldownHours when COOLDOWN is set without range", () => {
      const config = loadFromEnv({
        DISCORD_TOKEN: VALID_TOKEN,
        CHANNEL_IDS: CHANNEL_A,
        COOLDOWN: "2.5",
      });

      expect(config.cooldownHours).toBe(2.5);
      expect(config.cooldownMinHours).toBeUndefined();
      expect(config.cooldownMaxHours).toBeUndefined();
    });

    it.each(["0", "-2", "abc"])("should throw when COOLDOWN_MIN is invalid (%s)", (badValue) => {
      expect(() =>
        loadFromEnv({
          DISCORD_TOKEN: VALID_TOKEN,
          CHANNEL_IDS: CHANNEL_A,
          COOLDOWN_MIN: badValue,
        }),
      ).toThrow();
    });

    it("should throw when cooldown_min is greater than cooldown_max", () => {
      expect(() =>
        loadFromEnv({
          DISCORD_TOKEN: VALID_TOKEN,
          CHANNEL_IDS: CHANNEL_A,
          COOLDOWN_MIN: "5",
          COOLDOWN_MAX: "2",
        }),
      ).toThrow();
    });
  });

  describe("validation", () => {
    it("should throw when DISCORD_TOKEN is missing", () => {
      expect(() => loadFromEnv({ CHANNEL_IDS: CHANNEL_A })).toThrow();
    });

    it("should throw when DISCORD_TOKEN is the placeholder value", () => {
      expect(() =>
        loadFromEnv({
          DISCORD_TOKEN: "PUT YOUR TOKEN HERE",
          CHANNEL_IDS: CHANNEL_A,
        }),
      ).toThrow();
    });

    it("should throw when CHANNEL_IDS is missing", () => {
      expect(() => loadFromEnv({ DISCORD_TOKEN: VALID_TOKEN })).toThrow();
    });

    it("should throw when CHANNEL_IDS contains an invalid snowflake", () => {
      expect(() =>
        loadFromEnv({
          DISCORD_TOKEN: VALID_TOKEN,
          CHANNEL_IDS: "not-a-snowflake",
        }),
      ).toThrow();
    });

    it("should throw when WEBHOOK_URL is not a valid URL", () => {
      expect(() =>
        loadFromEnv({
          DISCORD_TOKEN: VALID_TOKEN,
          CHANNEL_IDS: CHANNEL_A,
          WEBHOOK_URL: "not-a-url",
        }),
      ).toThrow();
    });

    it("should throw when CUSTOM_STATUS exceeds 128 characters", () => {
      expect(() =>
        loadFromEnv({
          DISCORD_TOKEN: VALID_TOKEN,
          CHANNEL_IDS: CHANNEL_A,
          CUSTOM_STATUS: "x".repeat(129),
        }),
      ).toThrow();
    });
  });
});
