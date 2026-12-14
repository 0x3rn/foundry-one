import { createHash } from "node:crypto";
import type { ErrorGroupEntry, LogServiceClass, NormalizedLogEntry } from "@foundry/providers-core";
import { redactSensitiveMetadata } from "./index";

const BEARER_REGEX = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const JWT_REGEX = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g;
const POSTGRES_URI_REGEX = /\b(postgres(?:ql)?:\/\/[^:\s/]+:)[^@\s]+(@[^\s'"]+)/gi;
const SECRET_PREFIX_REGEX =
  /\b(sbp_[A-Za-z0-9]{12,}|sb_secret_[A-Za-z0-9_-]{10,}|sk_(?:live|test)_[A-Za-z0-9]{10,}|AIza[0-9A-Za-z_-]{20,})\b/g;
const QUERY_SECRET_REGEX =
  /([?&](?:password|secret|token|api_key|apikey|authorization|access_token|refresh_token)=)[^&\s'"]+/gi;

export function redactLogMessage(message: string): {
  readonly message: string;
  readonly redactedCount: number;
} {
  let redactedCount = 0;
  let output = message;

  output = output.replace(POSTGRES_URI_REGEX, (_m, prefix: string, suffix: string) => {
    redactedCount += 1;
    return `${prefix}[REDACTED]${suffix}`;
  });
  output = output.replace(BEARER_REGEX, (_m, prefix: string) => {
    redactedCount += 1;
    return `${prefix}[REDACTED]`;
  });
  output = output.replace(JWT_REGEX, () => {
    redactedCount += 1;
    return "[REDACTED_JWT]";
  });
  output = output.replace(SECRET_PREFIX_REGEX, () => {
    redactedCount += 1;
    return "[REDACTED_KEY]";
  });
  output = output.replace(QUERY_SECRET_REGEX, (_m, prefix: string) => {
    redactedCount += 1;
    return `${prefix}[REDACTED]`;
  });

  return { message: output, redactedCount };
}

function scrubUnknownStrings(value: unknown): { readonly value: unknown; readonly count: number } {
  if (typeof value === "string") {
    const scrubbed = redactLogMessage(value);
    return { value: scrubbed.message, count: scrubbed.redactedCount };
  }
  if (Array.isArray(value)) {
    let count = 0;
    const mapped = value.map((item) => {
      const next = scrubUnknownStrings(item);
      count += next.count;
      return next.value;
    });
    return { value: mapped, count };
  }
  if (value && typeof value === "object") {
    let count = 0;
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const next = scrubUnknownStrings(item);
      count += next.count;
      result[key] = next.value;
    }
    return { value: result, count };
  }
  return { value, count: 0 };
}

export function redactLogEntry(entry: NormalizedLogEntry): {
  readonly entry: NormalizedLogEntry;
  readonly redactedCount: number;
} {
  const msg = redactLogMessage(entry.message);
  let totalRedacted = msg.redactedCount;
  let metadata = entry.metadata;

  if (metadata) {
    const keyRedacted = redactSensitiveMetadata(metadata);
    const strRedacted = scrubUnknownStrings(keyRedacted);
    metadata = strRedacted.value as Readonly<Record<string, unknown>>;
    totalRedacted += strRedacted.count;
  }

  return {
    entry: {
      ...entry,
      message: msg.message,
      ...(metadata ? { metadata } : {}),
    },
    redactedCount: totalRedacted,
  };
}

/** Strips literal strings, numbers, and comments from SQL previews before display. */
export function redactSqlQueryPreview(sql: string, maxLength = 240): string {
  const withoutComments = sql.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ");
  const withoutStrings = withoutComments.replace(/'(?:''|[^'])*'/g, "?");
  const withoutNumbers = withoutStrings.replace(/\b\d+(?:\.\d+)?\b/g, "?");
  const collapsed = withoutNumbers.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, maxLength - 3)}...`;
}

export function computeErrorSignature(entry: {
  readonly service: LogServiceClass;
  readonly message: string;
  readonly statusCode?: number;
}): string {
  const normalized = entry.message
    .toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
    .replace(/\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?z?\b/g, "<ts>")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "<ip>")
    .replace(/'[^']*'/g, "'<str>'")
    .replace(/"[^"]*"/g, '"<str>"')
    .replace(/\b0x[0-9a-f]+\b/g, "<hex>")
    .replace(/\d+(?:\.\d+)?/g, "<num>")
    .replace(/\s+/g, " ")
    .trim();

  const statusPart = entry.statusCode !== undefined ? String(entry.statusCode) : "-";
  const digest = createHash("sha256")
    .update(`${entry.service}|${statusPart}|${normalized}`)
    .digest("hex")
    .slice(0, 16);
  return `err_${digest}`;
}

export function groupRecurringErrors(
  logs: readonly NormalizedLogEntry[],
  now = new Date(),
  bucketWindowMs = 60 * 60 * 1000,
): readonly ErrorGroupEntry[] {
  const nowMs = now.getTime();
  const recentStart = nowMs - bucketWindowMs;
  const previousStart = nowMs - bucketWindowMs * 2;

  const groups = new Map<
    string,
    {
      service: LogServiceClass;
      severity: "error" | "fatal";
      sampleMessage: string;
      occurrences: number;
      firstSeenAt: string;
      lastSeenAt: string;
      recentBucketCount: number;
      previousBucketCount: number;
      sampleResource?: string;
    }
  >();

  for (const entry of logs) {
    if (entry.severity !== "error" && entry.severity !== "fatal") {
      continue;
    }
    const signature =
      entry.errorSignature ??
      computeErrorSignature({
        service: entry.service,
        message: entry.message,
        statusCode: entry.statusCode,
      });

    const tsMs = Date.parse(entry.timestamp);
    const inRecent = Number.isFinite(tsMs) && tsMs >= recentStart;
    const inPrevious = Number.isFinite(tsMs) && tsMs >= previousStart && tsMs < recentStart;

    const existing = groups.get(signature);
    if (!existing) {
      groups.set(signature, {
        service: entry.service,
        severity: entry.severity,
        sampleMessage: entry.message,
        occurrences: 1,
        firstSeenAt: entry.timestamp,
        lastSeenAt: entry.timestamp,
        recentBucketCount: inRecent ? 1 : 0,
        previousBucketCount: inPrevious ? 1 : 0,
        ...(entry.resource ? { sampleResource: entry.resource } : {}),
      });
      continue;
    }

    existing.occurrences += 1;
    if (entry.severity === "fatal") existing.severity = "fatal";
    if (entry.timestamp < existing.firstSeenAt) existing.firstSeenAt = entry.timestamp;
    if (entry.timestamp > existing.lastSeenAt) {
      existing.lastSeenAt = entry.timestamp;
      existing.sampleMessage = entry.message;
      if (entry.resource) existing.sampleResource = entry.resource;
    }
    if (inRecent) existing.recentBucketCount += 1;
    else if (inPrevious) existing.previousBucketCount += 1;
  }

  return [...groups.entries()]
    .map(([signature, group]) => {
      let trend: ErrorGroupEntry["trend"] = "steady";
      if (group.previousBucketCount === 0 && group.recentBucketCount > 0) {
        trend = "new";
      } else if (group.recentBucketCount > group.previousBucketCount * 1.25) {
        trend = "rising";
      } else if (group.recentBucketCount < group.previousBucketCount * 0.75) {
        trend = "falling";
      }
      return {
        signature,
        service: group.service,
        severity: group.severity,
        sampleMessage: group.sampleMessage,
        occurrences: group.occurrences,
        firstSeenAt: group.firstSeenAt,
        lastSeenAt: group.lastSeenAt,
        trend,
        recentBucketCount: group.recentBucketCount,
        previousBucketCount: group.previousBucketCount,
        ...(group.sampleResource ? { sampleResource: group.sampleResource } : {}),
      };
    })
    .sort(
      (left, right) =>
        right.occurrences - left.occurrences || right.lastSeenAt.localeCompare(left.lastSeenAt),
    );
}
