import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import type { LogLevel } from "./logger";

export const DEFAULT_DISBOARD_BOT_ID = "302050872383242240";
const SNOWFLAKE_REGEX = /^\d{17,20}$/;

const snowflakeSchema = z
  .string()
  .trim()
  .regex(SNOWFLAKE_REGEX, "Must be a valid Discord snowflake ID (17-20 digits)");

const PRESENCE_STATUSES = ["online", "idle", "dnd", "invisible", "offline"] as const;
export type DiscordPresenceStatus = "online" | "idle" | "dnd" | "invisible";

const rawFileSchema = z
  .object({
    token: z.string().optional(),
    channel_id: z.union([z.string(), z.number()]).optional(),
    channel_ids: z.array(z.union([z.string(), z.number()])).optional(),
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
      .refine((val) => val !== "PUT YOUR TOKEN HERE", {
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
      .transform((val): DiscordPresenceStatus => (val === "offline" ? "invisible" : val)),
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

function parseOptionalNumber(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Environment variable ${name} must be a positive number, got "${raw}"`);
  }
  return parsed;
}

function parseChannelIds(
  env: Record<string, string | undefined>,
  fileConfig: z.infer<typeof rawFileSchema>,
): string[] {
  if (env.CHANNEL_IDS && env.CHANNEL_IDS.trim() !== "") {
    return env.CHANNEL_IDS.split(",")
      .map((id) => id.trim())
      .filter(Boolean);
  }
  if (env.CHANNEL_ID && env.CHANNEL_ID.trim() !== "") {
    return [env.CHANNEL_ID.trim()];
  }
  if (fileConfig.channel_ids && fileConfig.channel_ids.length > 0) {
    return fileConfig.channel_ids.map((id) => String(id).trim()).filter(Boolean);
  }
  if (fileConfig.channel_id !== undefined) {
    const id = String(fileConfig.channel_id).trim();
    return id ? [id] : [];
  }
  return [];
}

export interface LoadConfigOptions {
  configPath?: string;
  env?: Record<string, string | undefined>;
}

export function loadConfig(options: LoadConfigOptions = {}): AppConfig {
  const env = options.env ?? process.env;
  const configPath = options.configPath ?? env.CONFIG_PATH ?? "config/config.json";

  let fileConfig: z.infer<typeof rawFileSchema> = {};
  if (existsSync(configPath)) {
    const raw = readFileSync(configPath, "utf-8");
    const parsedJson: unknown = JSON.parse(raw);
    fileConfig = rawFileSchema.parse(parsedJson);
  }

  const token = env.DISCORD_TOKEN?.trim() || fileConfig.token?.trim() || "";
  const channelIds = parseChannelIds(env, fileConfig);

  const envCooldown = parseOptionalNumber(env.COOLDOWN, "COOLDOWN");
  const envCooldownMin = parseOptionalNumber(env.COOLDOWN_MIN, "COOLDOWN_MIN");
  const envCooldownMax = parseOptionalNumber(env.COOLDOWN_MAX, "COOLDOWN_MAX");

  const cooldownHours = envCooldown ?? fileConfig.cooldown;
  let cooldownMinHours = envCooldownMin ?? fileConfig.cooldown_min;
  let cooldownMaxHours = envCooldownMax ?? fileConfig.cooldown_max;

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

  const rawWebhook = env.WEBHOOK_URL?.trim() || fileConfig.webhook_url?.trim() || "";
  const webhookUrl = rawWebhook === "" ? undefined : rawWebhook;

  const logLevel = (env.LOG_LEVEL?.trim() || fileConfig.log_level || "info") as LogLevel;
  const disboardBotId =
    env.DISBOARD_BOT_ID?.trim() || fileConfig.disboard_bot_id?.trim() || DEFAULT_DISBOARD_BOT_ID;
  const status = (env.STATUS?.trim().toLowerCase() || fileConfig.status || "invisible") as
    | DiscordPresenceStatus
    | "offline";
  const rawCustomStatus = env.CUSTOM_STATUS?.trim() || fileConfig.custom_status?.trim() || "";
  const customStatus = rawCustomStatus === "" ? undefined : rawCustomStatus;

  return appConfigSchema.parse({
    token,
    channelIds,
    cooldownHours,
    cooldownMinHours,
    cooldownMaxHours,
    disboardBotId,
    webhookUrl,
    logLevel,
    status,
    customStatus,
  });
}
