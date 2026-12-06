import { afterEach, describe, expect, it, mock } from "bun:test";
import { ComponentType, MessageFlags, SeparatorSpacingSize } from "discord-api-types/v10";
import type { Logger } from "../src/logger";
import { sendWebhookNotification, WEBHOOK_COLORS } from "../src/webhook";

const originalFetch = globalThis.fetch;

function createTestLogger(): Logger {
  return {
    debug: mock(() => {}),
    info: mock(() => {}),
    warn: mock(() => {}),
    error: mock(() => {}),
  };
}

function mockFetch(impl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) {
  const fn = mock(impl);
  globalThis.fetch = fn as unknown as typeof fetch;
  return fn;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("sendWebhookNotification", () => {
  it("should do nothing when webhookUrl is undefined", async () => {
    const fetchSpy = mockFetch(async () => new Response(null, { status: 204 }));
    const logger = createTestLogger();

    await sendWebhookNotification(
      undefined,
      { title: "Test", description: "Body", color: WEBHOOK_COLORS.INFO },
      logger,
    );

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should append with_components=true while preserving existing query params when posting", async () => {
    let capturedUrl = "";
    mockFetch(async (input) => {
      capturedUrl = String(input);
      return new Response(null, { status: 204 });
    });

    await sendWebhookNotification(
      "https://discord.com/api/webhooks/123/token?thread_id=456",
      { title: "Bump", description: "Done", color: WEBHOOK_COLORS.SUCCESS },
      createTestLogger(),
    );

    const parsed = new URL(capturedUrl);
    expect(parsed.origin + parsed.pathname).toBe("https://discord.com/api/webhooks/123/token");
    expect(parsed.searchParams.get("thread_id")).toBe("456");
    expect(parsed.searchParams.get("with_components")).toBe("true");
  });

  it("should format a Components V2 Container without divider when fields are omitted", async () => {
    let capturedInit: RequestInit | undefined;
    mockFetch(async (_input, init) => {
      capturedInit = init;
      return new Response(null, { status: 204 });
    });

    await sendWebhookNotification(
      "https://discord.com/api/webhooks/123/token",
      {
        title: "Disboard Bump Failed",
        description: "Timed out",
        color: WEBHOOK_COLORS.ERROR,
      },
      createTestLogger(),
    );

    expect(capturedInit?.method).toBe("POST");
    expect(capturedInit?.headers).toEqual({ "Content-Type": "application/json" });

    const body = JSON.parse(String(capturedInit?.body)) as {
      flags: number;
      components: Array<{
        type: number;
        accent_color: number;
        components: Array<Record<string, unknown>>;
      }>;
    };

    expect(body.flags).toBe(MessageFlags.IsComponentsV2);
    expect(body.components).toHaveLength(1);

    const container = body.components[0];
    expect(container?.type).toBe(ComponentType.Container);
    expect(container?.accent_color).toBe(WEBHOOK_COLORS.ERROR);
    expect(container?.components).toHaveLength(3);
    expect(container?.components[0]).toEqual({
      type: ComponentType.TextDisplay,
      content: "### Disboard Bump Failed\nTimed out",
    });
    expect(container?.components[1]).toEqual({
      type: ComponentType.Separator,
      divider: false,
      spacing: SeparatorSpacingSize.Small,
    });
    expect(container?.components[2]?.type).toBe(ComponentType.TextDisplay);
    expect(String(container?.components[2]?.content)).toMatch(/^-# <t:\d+:R>$/);
  });

  it("should include a divider separator before field TextDisplays when fields are provided", async () => {
    let capturedBody = "";
    mockFetch(async (_input, init) => {
      capturedBody = String(init?.body);
      return new Response(null, { status: 204 });
    });

    await sendWebhookNotification(
      "https://discord.com/api/webhooks/123/token",
      {
        title: "Disboard Bump Sent",
        description: "Triggered `/bump` in <#123>.",
        color: WEBHOOK_COLORS.SUCCESS,
        fields: [
          { name: "Disboard Reply", value: "Bump done!" },
          { name: "Channel", value: "#bump" },
        ],
      },
      createTestLogger(),
    );

    const body = JSON.parse(capturedBody) as {
      components: Array<{ components: Array<Record<string, unknown>> }>;
    };
    const items = body.components[0]?.components ?? [];

    expect(items).toHaveLength(6);
    expect(items[1]).toEqual({
      type: ComponentType.Separator,
      divider: true,
      spacing: SeparatorSpacingSize.Small,
    });
    expect(items[2]).toEqual({
      type: ComponentType.TextDisplay,
      content: "**Disboard Reply**\nBump done!",
    });
    expect(items[3]).toEqual({
      type: ComponentType.TextDisplay,
      content: "**Channel**\n#bump",
    });
    expect(items[4]).toEqual({
      type: ComponentType.Separator,
      divider: false,
      spacing: SeparatorSpacingSize.Small,
    });
  });

  it("should log a warning without throwing when HTTP response is not OK", async () => {
    mockFetch(async () => new Response("rate limited", { status: 429 }));
    const logger = createTestLogger();

    await sendWebhookNotification(
      "https://discord.com/api/webhooks/123/token",
      { title: "Bump", description: "Done", color: WEBHOOK_COLORS.INFO },
      logger,
    );

    expect(logger.warn).toHaveBeenCalledWith("Webhook notification returned non-OK status", {
      status: 429,
    });
  });

  it("should log a warning without throwing when fetch rejects", async () => {
    mockFetch(async () => {
      throw new Error("network down");
    });
    const logger = createTestLogger();

    await sendWebhookNotification(
      "https://discord.com/api/webhooks/123/token",
      { title: "Bump", description: "Done", color: WEBHOOK_COLORS.INFO },
      logger,
    );

    expect(logger.warn).toHaveBeenCalledWith("Failed to send webhook notification", {
      error: "network down",
    });
  });
});
