import type { Logger } from "./logger";

export interface WebhookNotification {
  title: string;
  description: string;
  color: number;
  fields?: Array<{ name: string; value: string; inline?: boolean }>;
}

export const WEBHOOK_COLORS = {
  SUCCESS: 0x2ea043,
  ERROR: 0xd1242f,
  INFO: 0x1f6feb,
} as const;

export async function sendWebhookNotification(
  webhookUrl: string | undefined,
  notification: WebhookNotification,
  logger: Logger,
): Promise<void> {
  if (!webhookUrl) return;

  try {
    const response = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        embeds: [
          {
            title: notification.title,
            description: notification.description,
            color: notification.color,
            fields: notification.fields ?? [],
            timestamp: new Date().toISOString(),
          },
        ],
      }),
    });

    if (!response.ok) {
      logger.warn("Webhook notification returned non-OK status", {
        status: response.status,
      });
    }
  } catch (error) {
    logger.warn("Failed to send webhook notification", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
