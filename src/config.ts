import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import type { LogLevel } from "./logger";

export const DEFAULT_DISBOARD_BOT_ID = "302050872383242240";

const SNOWFLAKE_REGEX = /^\d{17,20}$/;
const PRESENCE_STATUSES = ["online", "idle", "dnd", "invisible", "offline"] as const;

export type DiscordPresenceStatus = "online" | "idle" | "dnd" | "invisible";

const snowflakeSchema = z
  .string()
  .trim()
  .regex(SNOWFLAKE_REGEX, "Must be a valid Discord snowflake ID (17-20 digits)");

const fileSchema = z
  .object({
    token: z.string().optional(),
    channel_ids: z
      .union([z.string(), z.number(), z.array(z.union([z.string(), z.number()]))])
      .optional(),
    cooldown: z.number().positive().optional(),
    cooldown_min: z.number().positive().optional(),
    cooldown_max: z.number().positive().optional(),
    disboard_bot_id: z.string().optional(),
    webhook_url: z.string().optional(),
    log_level: z.enum(["debug", "info", "warn", "error"]).optional(),
    status: z.enum(PRESENCE_STATUSES).optional(),
    custom_status: z.string().optional(),
  })
  .passthrough();

export const appConfigSchema = z
  .object({
    token: z
      .string()
      .trim()
      .min(1, "Discord token is required")
      .refine((v) => v !== "PUT YOUR TOKEN HERE", {
        message: "Replace the placeholder token with your actual Discord token",
      }),
    channelIds: z.array(snowflakeSchema).min(1, "At least one target channel ID is required"),
    cooldownHours: z.number().positive().optional(),
    cooldownMinHours: z.number().positive().optional(),
    cooldownMaxHours: z.number().positive().optional(),
    disboardBotId: snowflakeSchema.default(DEFAULT_DISBOARD_BOT_ID),
    webhookUrl: z.string().url("WEBHOOK_URL must be a valid URL").optional(),
    logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),
    status: z
      .enum(PRESENCE_STATUSES)
      .default("invisible")
      .transform((v): DiscordPresenceStatus => (v === "offline" ? "invisible" : v)),
    customStatus: z.string().trim().min(1).max(128).optional(),
  })
  .superRefine((data, ctx) => {
    if (
      data.cooldownMinHours !== undefined &&
      data.cooldownMaxHours !== undefined &&
      data.cooldownMinHours > data.cooldownMaxHours
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["cooldownMinHours"],
        message: "cooldown_min must be less than or equal to cooldown_max",
      });
    }
  });

export type AppConfig = z.infer<typeof appConfigSchema>;

function envNumber(value: string | undefined, name: string): number | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`Environment variable ${name} must be a positive number, got "${value}"`);
  }
  return num;
}

function resolveChannelIds(
  envValue: string | undefined,
  fileValue: z.infer<typeof fileSchema>["channel_ids"],
): string[] {
  if (envValue?.trim()) {
    return envValue
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (Array.isArray(fileValue)) {
    return fileValue.map((v) => String(v).trim()).filter(Boolean);
  }
  if (fileValue !== undefined) {
    return String(fileValue)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function resolveCooldowns(
  env: Record<string, string | undefined>,
  file: z.infer<typeof fileSchema>,
) {
  const cooldownHours = envNumber(env.COOLDOWN, "COOLDOWN") ?? file.cooldown;
  let cooldownMinHours = envNumber(env.COOLDOWN_MIN, "COOLDOWN_MIN") ?? file.cooldown_min;
  let cooldownMaxHours = envNumber(env.COOLDOWN_MAX, "COOLDOWN_MAX") ?? file.cooldown_max;

  if (
    cooldownHours === undefined &&
    cooldownMinHours === undefined &&
    cooldownMaxHours === undefined
  ) {
    cooldownMinHours = 2;
    cooldownMaxHours = 5;
  } else if (cooldownMinHours !== undefined && cooldownMaxHours === undefined) {
    cooldownMaxHours = cooldownMinHours;
  } else if (cooldownMaxHours !== undefined && cooldownMinHours === undefined) {
    cooldownMinHours = cooldownMaxHours;
  }

  return { cooldownHours, cooldownMinHours, cooldownMaxHours };
}

export interface LoadConfigOptions {
  configPath?: string;
  env?: Record<string, string | undefined>;
}

export function loadConfig(options: LoadConfigOptions = {}): AppConfig {
  const env = options.env ?? process.env;
  const configPath = options.configPath ?? env.CONFIG_PATH ?? "config/config.json";

  const file = existsSync(configPath)
    ? fileSchema.parse(JSON.parse(readFileSync(configPath, "utf-8")))
    : {};

  const { cooldownHours, cooldownMinHours, cooldownMaxHours } = resolveCooldowns(env, file);
  const webhookUrl = env.WEBHOOK_URL?.trim() || file.webhook_url?.trim() || undefined;
  const customStatus = env.CUSTOM_STATUS?.trim() || file.custom_status?.trim() || undefined;

  return appConfigSchema.parse({
    token: env.DISCORD_TOKEN?.trim() || file.token?.trim() || "",
    channelIds: resolveChannelIds(env.CHANNEL_IDS, file.channel_ids),
    cooldownHours,
    cooldownMinHours,
    cooldownMaxHours,
    disboardBotId:
      env.DISBOARD_BOT_ID?.trim() || file.disboard_bot_id?.trim() || DEFAULT_DISBOARD_BOT_ID,
    webhookUrl,
    logLevel: (env.LOG_LEVEL?.trim() || file.log_level || "info") as LogLevel,
    status: env.STATUS?.trim().toLowerCase() || file.status || "invisible",
    customStatus,
  });
}
