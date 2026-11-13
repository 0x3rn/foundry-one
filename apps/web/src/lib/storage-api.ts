const STORAGE_API_TIMEOUT_MS = 25_000;

/** Structured client error raised when a storage endpoint returns a failure or invalid JSON. */
export class StorageApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "StorageApiError";
  }
}

export interface StorageApiResponse<T> {
  readonly data: T;
  readonly error?: {
    readonly code: string;
    readonly message: string;
  };
}

function buildErrorMessage(
  payload: { readonly error?: { readonly code?: string; readonly message?: string } } | undefined,
  fallbackText: string | undefined,
  status: number,
): { readonly code: string; readonly message: string } {
  if (payload?.error?.message) {
    return {
      code: payload.error.code ?? "STORAGE_REQUEST_FAILED",
      message: payload.error.message,
    };
  }
  if (fallbackText && !fallbackText.trim().startsWith("<")) {
    return {
      code: "STORAGE_REQUEST_FAILED",
      message: fallbackText.trim().slice(0, 220),
    };
  }
  return {
    code: "STORAGE_REQUEST_FAILED",
    message: `Storage request failed with HTTP ${status}.`,
  };
}

/** Executes a bounded-timeout JSON request against the storage API and validates response structure. */
export async function fetchStorageApi<T>(
  input: string,
  init?: RequestInit,
): Promise<StorageApiResponse<T>> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), STORAGE_API_TIMEOUT_MS);

  try {
    const response = await fetch(input, {
      ...init,
      signal: controller.signal,
    });
    const rawText = await response.text();
    let parsed:
      | {
          readonly data?: T;
          readonly error?: { readonly code?: string; readonly message?: string };
        }
      | undefined;

    if (rawText.trim().length > 0) {
      try {
        parsed = JSON.parse(rawText) as {
          readonly data?: T;
          readonly error?: { readonly code?: string; readonly message?: string };
        };
      } catch {
        parsed = undefined;
      }
    }

    if (!response.ok || parsed?.error) {
      const normalized = buildErrorMessage(parsed, rawText, response.status);
      throw new StorageApiError(normalized.code, normalized.message, response.status);
    }

    if (!parsed || parsed.data === undefined) {
      throw new StorageApiError(
        "INVALID_RESPONSE",
        `Storage API returned an empty or unexpected response (HTTP ${response.status}).`,
        response.status,
      );
    }

    return {
      data: parsed.data,
    };
  } catch (error) {
    if (error instanceof StorageApiError) throw error;
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new StorageApiError(
        "REQUEST_TIMEOUT",
        "Storage request timed out while waiting for Supabase.",
        504,
      );
    }
    throw new StorageApiError(
      "NETWORK_ERROR",
      error instanceof Error ? error.message : "Network error while calling storage API.",
      0,
    );
  } finally {
    clearTimeout(timeout);
  }
}

/** Parses an attachment filename from a Content-Disposition header with safe fallback. */
export function extractDownloadFilename(
  contentDisposition: string | null,
  fallbackPath: string,
): string {
  const fallback = fallbackPath.split("/").pop() || "download";
  if (!contentDisposition) return fallback;
  const match = /filename="?([^";\r\n]+)"?/i.exec(contentDisposition);
  return match?.[1]?.trim() || fallback;
}
