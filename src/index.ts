import { Client } from "discord.js-selfbot-v13";
import { BumpRunner } from "./bumper";
import { loadConfig } from "./config";
import { createLogger } from "./logger";

function main(): void {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);

  const client = new Client();
  const runner = new BumpRunner(client, config, logger);

  const shutdown = (signal: string): void => {
    logger.info(`Received ${signal}, shutting down cleanly...`);
    runner.stop();
    client.destroy();
    process.exit(0);
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  client.once("ready", () => {
    const tag = client.user?.tag ?? client.user?.username ?? "unknown";
    const id = client.user?.id ?? "unknown";
    logger.info(`Logged in as ${tag} (${id})`);
    runner.start();
  });

  client.on("error", (error) => {
    logger.error("Discord client error", {
      error: error instanceof Error ? error.message : String(error),
    });
  });

  client.login(config.token).catch((error) => {
    logger.error("Failed to login to Discord", {
      error: error instanceof Error ? error.message : String(error),
    });
    process.exit(1);
  });
}

main();
