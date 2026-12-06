import { ComponentType, MessageFlags, SeparatorSpacingSize } from "discord-api-types/v10";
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

function buildWebhookUrl(rawUrl: string): string {
  const url = new URL(rawUrl);
  url.searchParams.set("with_components", "true");
  return url.toString();
}

function buildContainerComponents(
  notification: WebhookNotification,
): Array<Record<string, unknown>> {
  const components: Array<Record<string, unknown>> = [
    {
      type: ComponentType.TextDisplay,
      content: `### ${notification.title}\n${notification.description}`,
    },
  ];

  if (notification.fields?.length) {
    components.push(
      { type: ComponentType.Separator, divider: true, spacing: SeparatorSpacingSize.Small },
      ...notification.fields.map((field) => ({
        type: ComponentType.TextDisplay,
        content: `**${field.name}**\n${field.value}`,
      })),
    );
  }

  components.push(
    { type: ComponentType.Separator, divider: false, spacing: SeparatorSpacingSize.Small },
    { type: ComponentType.TextDisplay, content: `-# <t:${Math.floor(Date.now() / 1000)}:R>` },
  );

  return components;
}

export async function sendWebhookNotification(
  webhookUrl: string | undefined,
  notification: WebhookNotification,
  logger: Logger,
): Promise<void> {
  if (!webhookUrl) return;

  try {
    const response = await fetch(buildWebhookUrl(webhookUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        flags: MessageFlags.IsComponentsV2,
        components: [
          {
            type: ComponentType.Container,
            accent_color: notification.color,
            components: buildContainerComponents(notification),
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
