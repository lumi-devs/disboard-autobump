import { BumpRunner } from "./bumper";
import { loadConfig } from "./config";
import { RawDiscordClient } from "./discord";
import { createLogger } from "./logger";
import { sendWebhookNotification, WEBHOOK_COLORS } from "./webhook";

function startHealthServer(port: number, isHealthy: () => boolean): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/health") {
        const connected = isHealthy();
        return Response.json(
          { status: connected ? "ok" : "degraded", connected },
          { status: connected ? 200 : 503 },
        );
      }
      return new Response("Not Found", { status: 404 });
    },
  });
}

function main(): void {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const healthPort = Number(process.env.HEALTH_PORT ?? 3000);

  let started = false;
  let runner: BumpRunner | null = null;

  const client = new RawDiscordClient(config.token, logger, {
    presence: {
      status: config.status,
      customStatus: config.customStatus,
    },
    onReady: (user) => {
      logger.info(`Logged in as ${user.username} (${user.id})`, {
        status: config.status,
        ...(config.customStatus ? { customStatus: config.customStatus } : {}),
      });
      client.updatePresence();
      if (!started) {
        started = true;
        runner?.start();
      } else {
        runner?.resume();
      }
    },
    onResumed: () => {
      client.updatePresence();
      runner?.resume();
    },
    onDisconnect: () => {
      runner?.pause();
    },
    onFatalError: (code, reason) => {
      runner?.stop();
      void sendWebhookNotification(
        config.webhookUrl,
        {
          title: "Autobump Stopped (Fatal Gateway Error)",
          description: `Discord Gateway closed with code \`${code}\`: ${reason}`,
          color: WEBHOOK_COLORS.ERROR,
        },
        logger,
      ).finally(() => {
        process.exit(1);
      });
    },
  });

  runner = new BumpRunner(client, config, logger);

  const healthServer = startHealthServer(healthPort, () => client.isConnected());
  logger.debug(`Healthcheck server listening on 127.0.0.1:${healthPort}/health`);

  const shutdown = (signal: string): void => {
    logger.info(`Received ${signal}, shutting down cleanly...`);
    runner?.stop();
    client.destroy();
    void healthServer.stop(true);
    process.exit(0);
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  client.connect();
}

main();
