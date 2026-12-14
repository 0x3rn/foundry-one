import { randomUUID } from "node:crypto";
import { URL } from "node:url";
import { redactLogMessage, redactSensitiveMetadata } from "./index";

export interface CorrelationContext {
  readonly requestId: string;
}

export function resolveCorrelationId(headers?: { get(name: string): string | null }): string {
  const incoming = headers?.get("x-request-id")?.trim();
  if (incoming && incoming.length <= 128 && /^[A-Za-z0-9._-]+$/.test(incoming)) {
    return incoming;
  }
  return randomUUID();
}

export function withCorrelationHeaders(
  requestId: string,
  extra?: Readonly<Record<string, string>>,
): Record<string, string> {
  return {
    "X-Request-Id": requestId,
    ...(extra ?? {}),
  };
}

export interface SentryReportInput {
  readonly error: unknown;
  readonly requestId: string;
  readonly route?: string;
  readonly workspaceId?: string;
  readonly projectId?: string;
  readonly tags?: Readonly<Record<string, string>>;
  readonly extra?: Readonly<Record<string, unknown>>;
}

export interface ScrubbedSentryEvent {
  readonly event_id: string;
  readonly timestamp: string;
  readonly level: "error";
  readonly platform: "javascript";
  readonly message: string;
  readonly tags: Readonly<Record<string, string>>;
  readonly extra: Readonly<Record<string, unknown>>;
}

export function buildScrubbedSentryEvent(input: SentryReportInput): ScrubbedSentryEvent {
  const rawMessage =
    input.error instanceof Error
      ? `${input.error.name}: ${input.error.message}`
      : String(input.error);
  const scrubbedMessage = redactLogMessage(rawMessage).message;

  const extra = redactSensitiveMetadata({
    requestId: input.requestId,
    ...(input.route ? { route: input.route } : {}),
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.extra ?? {}),
  });

  return {
    event_id: randomUUID().replace(/-/g, ""),
    timestamp: new Date().toISOString(),
    level: "error",
    platform: "javascript",
    message: scrubbedMessage,
    tags: {
      requestId: input.requestId,
      ...(input.route ? { route: input.route } : {}),
      ...(input.tags ?? {}),
    },
    extra,
  };
}

export async function reportErrorToSentry(
  input: SentryReportInput,
  options?: {
    readonly dsn?: string;
    readonly httpFetch?: (
      url: string,
      init: {
        readonly method: "POST";
        readonly headers: Readonly<Record<string, string>>;
        readonly body: string;
      },
    ) => Promise<{ readonly ok: boolean }>;
  },
): Promise<{ readonly sent: boolean; readonly event: ScrubbedSentryEvent }> {
  const event = buildScrubbedSentryEvent(input);
  const dsn = (options?.dsn ?? process.env.SENTRY_DSN ?? "").trim();
  if (!dsn) {
    return { sent: false, event };
  }

  let endpoint: string;
  try {
    const parsed = new URL(dsn);
    const projectId = parsed.pathname.replace(/^\/+/, "");
    const publicKey = parsed.username;
    if (!projectId || !publicKey || parsed.protocol !== "https:") {
      return { sent: false, event };
    }
    endpoint = `${parsed.origin}/api/${projectId}/envelope/`;
  } catch {
    return { sent: false, event };
  }

  const envelope = `${JSON.stringify({ event_id: event.event_id, dsn })}\n${JSON.stringify({ type: "event" })}\n${JSON.stringify(event)}`;
  const fetchImpl =
    options?.httpFetch ?? ((url, init) => globalThis.fetch(url, init) as Promise<{ ok: boolean }>);

  try {
    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-sentry-envelope" },
      body: envelope,
    });
    return { sent: res.ok, event };
  } catch {
    return { sent: false, event };
  }
}
