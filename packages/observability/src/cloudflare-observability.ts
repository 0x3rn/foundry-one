import { redactLogMessage, redactSensitiveMetadata } from "./index";

export interface CloudflareWorkerLogInput {
  readonly event: string;
  readonly requestId?: string;
  readonly workspaceId?: string;
  readonly projectId?: string;
  readonly provider?: string;
  readonly route?: string;
  readonly error?: unknown;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/**
 * Emits secret-scrubbed structured JSON events for native Cloudflare Workers Logs,
 * Traces, and built-in Cloudflare Issues grouping without external SDK dependencies.
 */
export function emitCloudflareWorkerLog(
  level: "info" | "warn" | "error",
  input: CloudflareWorkerLogInput,
): Readonly<Record<string, unknown>> {
  const scrubbedError =
    input.error !== undefined
      ? redactLogMessage(
          input.error instanceof Error
            ? `${input.error.name}: ${input.error.message}`
            : String(input.error),
        ).message
      : undefined;

  const entry: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    level,
    event: input.event,
    ...(input.requestId ? { requestId: input.requestId } : {}),
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.route ? { route: input.route } : {}),
    ...(scrubbedError ? { error: scrubbedError } : {}),
    ...(input.metadata ? { metadata: redactSensitiveMetadata(input.metadata) } : {}),
  };

  const serialized = JSON.stringify(entry);
  const sink = (
    globalThis as {
      readonly console?: {
        log(message: string): void;
        warn(message: string): void;
        error(message: string): void;
      };
    }
  ).console;

  if (level === "error") {
    sink?.error(serialized);
  } else if (level === "warn") {
    sink?.warn(serialized);
  } else {
    sink?.log(serialized);
  }

  return entry;
}
