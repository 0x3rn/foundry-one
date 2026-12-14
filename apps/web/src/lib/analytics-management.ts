export class AnalyticsRequestValidationError extends Error {
  readonly code = "INVALID_ANALYTICS_REQUEST" as const;

  constructor(message: string) {
    super(message);
    this.name = "AnalyticsRequestValidationError";
  }
}

export interface ParsedAnalyticsGetRequest {
  readonly workspaceId?: string;
  readonly windowDays: number;
  readonly bypassCache: boolean;
}

export type ParsedAnalyticsPostRequest =
  | {
      readonly operation: "collect-snapshots";
      readonly workspaceId?: string;
      readonly intervalMinutes: number;
    }
  | {
      readonly operation: "toggle-favorite";
      readonly workspaceId?: string;
      readonly projectId: string;
      readonly favorite: boolean;
    };

export function analyticsCacheKey(workspaceId: string, windowDays: number): string {
  return `analytics:${workspaceId}:w${windowDays}`;
}

export function parseAnalyticsGetRequest(url: string): ParsedAnalyticsGetRequest {
  const parsed = new URL(url);
  const workspaceId = parsed.searchParams.get("workspaceId")?.trim() || undefined;
  const windowRaw = parsed.searchParams.get("windowDays");
  let windowDays = 30;
  if (windowRaw !== null && windowRaw.trim() !== "") {
    const num = Number(windowRaw);
    if (!Number.isInteger(num) || num < 1 || num > 90) {
      throw new AnalyticsRequestValidationError("windowDays must be an integer between 1 and 90.");
    }
    windowDays = num;
  }
  const bypassCache = parsed.searchParams.get("refresh") === "true";
  return {
    ...(workspaceId ? { workspaceId } : {}),
    windowDays,
    bypassCache,
  };
}

export async function parseAnalyticsPostRequest(
  request: Request,
): Promise<ParsedAnalyticsPostRequest> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    throw new AnalyticsRequestValidationError("Request body must be valid JSON.");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new AnalyticsRequestValidationError("Request body must be a JSON object.");
  }
  const body = raw as Record<string, unknown>;
  const operation = typeof body.operation === "string" ? body.operation.trim() : "";
  const workspaceId =
    typeof body.workspaceId === "string" && body.workspaceId.trim()
      ? body.workspaceId.trim()
      : undefined;

  if (operation === "collect-snapshots") {
    const rawInterval = body.intervalMinutes;
    const intervalMinutes =
      typeof rawInterval === "number" && Number.isInteger(rawInterval)
        ? Math.max(1, Math.min(1440, rawInterval))
        : 15;
    return {
      operation: "collect-snapshots",
      ...(workspaceId ? { workspaceId } : {}),
      intervalMinutes,
    };
  }

  if (operation === "toggle-favorite") {
    const projectId = typeof body.projectId === "string" ? body.projectId.trim() : "";
    if (!projectId) {
      throw new AnalyticsRequestValidationError("projectId is required.");
    }
    if (typeof body.favorite !== "boolean") {
      throw new AnalyticsRequestValidationError("favorite must be a boolean.");
    }
    return {
      operation: "toggle-favorite",
      ...(workspaceId ? { workspaceId } : {}),
      projectId,
      favorite: body.favorite,
    };
  }

  throw new AnalyticsRequestValidationError(
    "operation must be collect-snapshots or toggle-favorite.",
  );
}
