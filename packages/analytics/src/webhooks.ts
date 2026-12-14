import { assertSafeWebhookUrl, signWebhookPayload, type NotificationFetchLike } from "./alerts";

export type FoundryWebhookEventType =
  | "project.connected"
  | "project.disconnected"
  | "security.issue.detected"
  | "database.threshold"
  | "function.failure";

export const ALL_WEBHOOK_EVENTS: readonly FoundryWebhookEventType[] = [
  "project.connected",
  "project.disconnected",
  "security.issue.detected",
  "database.threshold",
  "function.failure",
];

export interface FoundryWebhookDeliveryInput {
  readonly webhookUrl: string;
  readonly signingSecret: string;
  readonly eventType: FoundryWebhookEventType;
  readonly deliveryId: string;
  readonly workspaceId: string;
  readonly projectId?: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly httpFetch?: NotificationFetchLike;
}

export interface FoundryWebhookDeliveryResult {
  readonly deliveryId: string;
  readonly eventType: FoundryWebhookEventType;
  readonly delivered: boolean;
  readonly statusCode?: number;
  readonly errorMessage?: string;
  readonly signatureHeader: string;
}

export async function deliverFoundryWebhook(
  input: FoundryWebhookDeliveryInput,
): Promise<FoundryWebhookDeliveryResult> {
  const safeUrl = assertSafeWebhookUrl(input.webhookUrl);
  const body = JSON.stringify({
    id: input.deliveryId,
    event: input.eventType,
    workspaceId: input.workspaceId,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    timestamp: new Date().toISOString(),
    data: input.data,
  });
  const signatureHeader = signWebhookPayload(body, input.signingSecret);
  const fetchFn: NotificationFetchLike =
    input.httpFetch ??
    ((url, init) =>
      globalThis.fetch(url, init).then((response) => ({
        ok: response.ok,
        status: response.status,
      })));

  try {
    const response = await fetchFn(safeUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-foundry-event": input.eventType,
        "x-foundry-delivery": input.deliveryId,
        "x-foundry-signature": signatureHeader,
      },
      body,
    });
    if (!response.ok) {
      return {
        deliveryId: input.deliveryId,
        eventType: input.eventType,
        delivered: false,
        statusCode: response.status,
        errorMessage: `Webhook endpoint returned HTTP ${response.status}.`,
        signatureHeader,
      };
    }
    return {
      deliveryId: input.deliveryId,
      eventType: input.eventType,
      delivered: true,
      statusCode: response.status,
      signatureHeader,
    };
  } catch (error) {
    return {
      deliveryId: input.deliveryId,
      eventType: input.eventType,
      delivered: false,
      errorMessage: error instanceof Error ? error.message : "Webhook delivery network error.",
      signatureHeader,
    };
  }
}
