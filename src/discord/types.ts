import type { APIApplicationCommand, APIUser } from "discord-api-types/v10";

export type ExtendedApplicationCommand = APIApplicationCommand & {
  name_default?: string;
};

export interface ApplicationCommandIndexResponse {
  applications?: Array<{ id: string; bot_id?: string }>;
  application_commands?: ExtendedApplicationCommand[];
}

export interface CachedSlashCommand {
  applicationId: string;
  command: ExtendedApplicationCommand;
}

export interface PresenceConfig {
  status: "online" | "idle" | "dnd" | "invisible";
  customStatus?: string;
}

export interface DiscordClientEvents {
  onReady?: (user: APIUser) => void;
  onResumed?: () => void;
  onDisconnect?: (code: number, reason: string) => void;
  onFatalError?: (code: number, reason: string) => void;
}

export class DiscordRateLimitError extends Error {
  constructor(
    public readonly retryAfterMs: number,
    message = `Rate limited by Discord API (retry after ${retryAfterMs}ms)`,
  ) {
    super(message);
    this.name = "DiscordRateLimitError";
  }
}

export class DiscordGatewayDisconnectedError extends Error {
  constructor(message = "Discord Gateway is not connected") {
    super(message);
    this.name = "DiscordGatewayDisconnectedError";
  }
}
