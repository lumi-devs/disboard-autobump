export type LogLevel = "debug" | "info" | "warn" | "error";

const LOG_PRIORITY = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
} as const satisfies Record<LogLevel, number>;

const CONSOLE_METHOD = {
  debug: "log",
  info: "log",
  warn: "warn",
  error: "error",
} as const satisfies Record<LogLevel, "log" | "warn" | "error">;

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export function createLogger(level: LogLevel = "info"): Logger {
  const minPriority = LOG_PRIORITY[level];

  const write = (msgLevel: LogLevel, message: string, meta?: Record<string, unknown>): void => {
    if (LOG_PRIORITY[msgLevel] < minPriority) return;
    const timestamp = new Date().toISOString();
    const suffix = meta && Object.keys(meta).length > 0 ? ` ${JSON.stringify(meta)}` : "";
    console[CONSOLE_METHOD[msgLevel]](
      `[${timestamp}] [${msgLevel.toUpperCase()}] ${message}${suffix}`,
    );
  };

  return {
    debug: (message, meta) => write("debug", message, meta),
    info: (message, meta) => write("info", message, meta),
    warn: (message, meta) => write("warn", message, meta),
    error: (message, meta) => write("error", message, meta),
  };
}
