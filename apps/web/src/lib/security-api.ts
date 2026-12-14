const SECURITY_API_TIMEOUT_MS = 25_000;

export class SecurityApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "SecurityApiError";
  }
}

export interface SecurityApiResponse<T> {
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
      code: payload.error.code ?? "SECURITY_REQUEST_FAILED",
      message: payload.error.message,
    };
  }
  if (fallbackText && !fallbackText.trim().startsWith("<")) {
    return {
      code: "SECURITY_REQUEST_FAILED",
      message: fallbackText.trim().slice(0, 220),
    };
  }
  return {
    code: "SECURITY_REQUEST_FAILED",
    message: `Security request failed with HTTP ${status}.`,
  };
}

export async function fetchSecurityApi<T>(
  input: string,
  init?: RequestInit,
): Promise<SecurityApiResponse<T>> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), SECURITY_API_TIMEOUT_MS);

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
      throw new SecurityApiError(normalized.code, normalized.message, response.status);
    }

    if (!parsed || parsed.data === undefined) {
      throw new SecurityApiError(
        "INVALID_RESPONSE",
        `Security API returned an empty or unexpected response (HTTP ${response.status}).`,
        response.status,
      );
    }

    return { data: parsed.data };
  } catch (error) {
    if (error instanceof SecurityApiError) throw error;
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new SecurityApiError(
        "REQUEST_TIMEOUT",
        "Security request timed out while waiting for provider response.",
        504,
      );
    }
    throw new SecurityApiError(
      "NETWORK_ERROR",
      error instanceof Error ? error.message : "Network error while calling security API.",
      0,
    );
  } finally {
    clearTimeout(timeout);
  }
}
