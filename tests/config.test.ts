import { afterEach, describe, expect, test } from "bun:test";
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
    test("loads valid configuration from environment variables with defaults", () => {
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

    test("normalizes status case, maps offline to invisible, and trims customStatus", () => {
      const offline = loadFromEnv({
        DISCORD_TOKEN: VALID_TOKEN,
        CHANNEL_IDS: CHANNEL_A,
        STATUS: "offline",
        CUSTOM_STATUS: "  chilling  ",
      });
      expect(offline.status).toBe("invisible");
      expect(offline.customStatus).toBe("chilling");

      const online = loadFromEnv({
        DISCORD_TOKEN: VALID_TOKEN,
        CHANNEL_IDS: CHANNEL_A,
        STATUS: "ONLINE",
        CUSTOM_STATUS: "   ",
      });
      expect(online.status).toBe("online");
      expect(online.customStatus).toBeUndefined();
    });

    test("supports comma-separated CHANNEL_IDS and env overrides over config file", () => {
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

    test("reads CONFIG_PATH from env and parses numeric channel_ids from file", () => {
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
    test("mirrors single-sided COOLDOWN_MIN or COOLDOWN_MAX to both bounds", () => {
      const minOnly = loadFromEnv({
        DISCORD_TOKEN: VALID_TOKEN,
        CHANNEL_IDS: CHANNEL_A,
        COOLDOWN_MIN: "3",
      });
      expect(minOnly.cooldownMinHours).toBe(3);
      expect(minOnly.cooldownMaxHours).toBe(3);

      const maxOnly = loadFromEnv({
        DISCORD_TOKEN: VALID_TOKEN,
        CHANNEL_IDS: CHANNEL_A,
        COOLDOWN_MAX: "4",
      });
      expect(maxOnly.cooldownMinHours).toBe(4);
      expect(maxOnly.cooldownMaxHours).toBe(4);
    });

    test("uses fixed COOLDOWN without setting range defaults", () => {
      const config = loadFromEnv({
        DISCORD_TOKEN: VALID_TOKEN,
        CHANNEL_IDS: CHANNEL_A,
        COOLDOWN: "2.5",
      });

      expect(config.cooldownHours).toBe(2.5);
      expect(config.cooldownMinHours).toBeUndefined();
      expect(config.cooldownMaxHours).toBeUndefined();
    });

    test("rejects non-positive or non-numeric cooldown env vars", () => {
      for (const badValue of ["0", "-2", "abc"]) {
        expect(() =>
          loadFromEnv({
            DISCORD_TOKEN: VALID_TOKEN,
            CHANNEL_IDS: CHANNEL_A,
            COOLDOWN_MIN: badValue,
          }),
        ).toThrow();
      }
    });

    test("rejects cooldown_min greater than cooldown_max", () => {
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
    test("rejects missing or placeholder token", () => {
      expect(() => loadFromEnv({ CHANNEL_IDS: CHANNEL_A })).toThrow();
      expect(() =>
        loadFromEnv({
          DISCORD_TOKEN: "PUT YOUR TOKEN HERE",
          CHANNEL_IDS: CHANNEL_A,
        }),
      ).toThrow();
    });

    test("rejects missing or invalid channel snowflakes", () => {
      expect(() => loadFromEnv({ DISCORD_TOKEN: VALID_TOKEN })).toThrow();
      expect(() =>
        loadFromEnv({
          DISCORD_TOKEN: VALID_TOKEN,
          CHANNEL_IDS: "not-a-snowflake",
        }),
      ).toThrow();
    });

    test("rejects invalid webhook URL and overly long customStatus", () => {
      expect(() =>
        loadFromEnv({
          DISCORD_TOKEN: VALID_TOKEN,
          CHANNEL_IDS: CHANNEL_A,
          WEBHOOK_URL: "not-a-url",
        }),
      ).toThrow();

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
