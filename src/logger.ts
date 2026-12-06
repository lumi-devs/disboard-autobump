export type LogLevel = "debug" | "info" | "warn" | "error";

const LOG_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

function formatMeta(meta?: Record<string, unknown>): string {
  if (!meta || Object.keys(meta).length === 0) return "";
  return ` ${JSON.stringify(meta)}`;
}

export function createLogger(level: LogLevel = "info"): Logger {
  const minPriority = LOG_PRIORITY[level];

  const write = (msgLevel: LogLevel, message: string, meta?: Record<string, unknown>): void => {
    if (LOG_PRIORITY[msgLevel] < minPriority) return;
    const timestamp = new Date().toISOString();
    const line = `[${timestamp}] [${msgLevel.toUpperCase()}] ${message}${formatMeta(meta)}`;

    if (msgLevel === "error") {
      console.error(line);
    } else if (msgLevel === "warn") {
      console.warn(line);
    } else {
      console.log(line);
    }
  };

  return {
    debug: (message, meta) => write("debug", message, meta),
    info: (message, meta) => write("info", message, meta),
    warn: (message, meta) => write("warn", message, meta),
    error: (message, meta) => write("error", message, meta),
  };
}
