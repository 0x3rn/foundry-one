import type { LogQueryInput, LogServiceClass, LogSeverityLevel } from "@foundry/providers-core";

export const MAX_OBSERVABILITY_LOG_LIMIT = 200;
export const DEFAULT_OBSERVABILITY_LOG_LIMIT = 50;

export type ObservabilityGetResource =
  "overview" | "functions" | "function-detail" | "logs" | "errors" | "performance";

export interface ParsedObservabilityGetRequest {
  readonly resource: ObservabilityGetResource;
  readonly functionId?: string;
  readonly logQuery: LogQueryInput;
}

export class ObservabilityRequestValidationError extends Error {
  readonly code = "INVALID_OBSERVABILITY_REQUEST" as const;

  constructor(message: string) {
    super(message);
    this.name = "ObservabilityRequestValidationError";
  }
}

const VALID_RESOURCES = new Set<string>([
  "overview",
  "functions",
  "function-detail",
  "logs",
  "errors",
  "performance",
]);
const VALID_SERVICES = new Set<LogServiceClass>([
  "api",
  "database",
  "auth",
  "storage",
  "functions",
  "system",
]);
const VALID_SEVERITIES = new Set<LogSeverityLevel>(["debug", "info", "warn", "error", "fatal"]);

function parseOptionalIsoDate(raw: string | null, field: string): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  const parsed = new Date(raw.trim());
  if (Number.isNaN(parsed.getTime())) {
    throw new ObservabilityRequestValidationError(`${field} must be a valid ISO timestamp.`);
  }
  return parsed.toISOString();
}

function parseCsvEnum<T extends string>(
  raw: string | null,
  allowed: ReadonlySet<T>,
  field: string,
): readonly T[] | undefined {
  if (!raw || !raw.trim()) return undefined;
  const values = raw
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  for (const value of values) {
    if (!allowed.has(value as T)) {
      throw new ObservabilityRequestValidationError(`Invalid ${field} filter value "${value}".`);
    }
  }
  return values.length > 0 ? (values as T[]) : undefined;
}

export function parseObservabilityGetRequest(url: string): ParsedObservabilityGetRequest {
  const parsedUrl = new URL(url);
  const resource = parsedUrl.searchParams.get("resource") ?? "overview";
  if (!VALID_RESOURCES.has(resource)) {
    throw new ObservabilityRequestValidationError(
      "resource must be overview, functions, function-detail, logs, errors, or performance.",
    );
  }

  const functionId = parsedUrl.searchParams.get("functionId")?.trim() || undefined;
  if (resource === "function-detail" && !functionId) {
    throw new ObservabilityRequestValidationError(
      "functionId is required when resource=function-detail.",
    );
  }

  const services = parseCsvEnum(parsedUrl.searchParams.get("services"), VALID_SERVICES, "services");
  const severities = parseCsvEnum(
    parsedUrl.searchParams.get("severities"),
    VALID_SEVERITIES,
    "severities",
  );
  const search = parsedUrl.searchParams.get("search")?.trim() || undefined;
  const since = parseOptionalIsoDate(parsedUrl.searchParams.get("since"), "since");
  const until = parseOptionalIsoDate(parsedUrl.searchParams.get("until"), "until");
  if (since && until && since > until) {
    throw new ObservabilityRequestValidationError("since must be earlier than until.");
  }

  const requestId = parsedUrl.searchParams.get("requestId")?.trim() || undefined;
  const userId = parsedUrl.searchParams.get("userId")?.trim() || undefined;
  const targetResource = parsedUrl.searchParams.get("target")?.trim() || undefined;

  const limitRaw = parsedUrl.searchParams.get("limit");
  let limit = DEFAULT_OBSERVABILITY_LOG_LIMIT;
  if (limitRaw !== null && limitRaw.trim() !== "") {
    const parsedLimit = Number(limitRaw);
    if (
      !Number.isInteger(parsedLimit) ||
      parsedLimit < 1 ||
      parsedLimit > MAX_OBSERVABILITY_LOG_LIMIT
    ) {
      throw new ObservabilityRequestValidationError(
        `limit must be an integer between 1 and ${MAX_OBSERVABILITY_LOG_LIMIT}.`,
      );
    }
    limit = parsedLimit;
  }

  const cursorRaw = parsedUrl.searchParams.get("cursor")?.trim();
  if (cursorRaw !== undefined && cursorRaw !== "" && !/^\d+$/.test(cursorRaw)) {
    throw new ObservabilityRequestValidationError("cursor must be a non-negative integer.");
  }

  return {
    resource: resource as ObservabilityGetResource,
    ...(functionId ? { functionId } : {}),
    logQuery: {
      ...(services ? { services } : {}),
      ...(severities ? { severities } : {}),
      ...(search ? { search } : {}),
      ...(since ? { since } : {}),
      ...(until ? { until } : {}),
      ...(requestId ? { requestId } : {}),
      ...(userId ? { userId } : {}),
      ...(targetResource ? { resource: targetResource } : {}),
      limit,
      ...(cursorRaw ? { cursor: cursorRaw } : {}),
    },
  };
}

export function scrubObservabilityAuditMetadata(
  metadata: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const blocked = new Set([
    "servicerolekey",
    "managementapitoken",
    "databaseurl",
    "token",
    "authorization",
  ]);
  return Object.fromEntries(
    Object.entries(metadata).filter(([key]) => !blocked.has(key.toLowerCase())),
  );
}
