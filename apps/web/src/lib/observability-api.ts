const OBSERVABILITY_API_TIMEOUT_MS = 25_000;

export class ObservabilityApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ObservabilityApiError";
  }
}

export interface ObservabilityApiResponse<T> {
  readonly data: T;
}

export async function fetchObservabilityApi<T>(
  input: string,
  init?: RequestInit,
): Promise<ObservabilityApiResponse<T>> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), OBSERVABILITY_API_TIMEOUT_MS);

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
      throw new ObservabilityApiError(
        parsed?.error?.code ?? "OBSERVABILITY_REQUEST_FAILED",
        parsed?.error?.message ?? `Observability request failed with HTTP ${response.status}.`,
        response.status,
      );
    }

    if (!parsed || parsed.data === undefined) {
      throw new ObservabilityApiError(
        "INVALID_RESPONSE",
        `Observability API returned an unexpected response (HTTP ${response.status}).`,
        response.status,
      );
    }

    return { data: parsed.data };
  } catch (error) {
    if (error instanceof ObservabilityApiError) throw error;
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new ObservabilityApiError(
        "REQUEST_TIMEOUT",
        "Observability request timed out while waiting for provider telemetry.",
        504,
      );
    }
    throw new ObservabilityApiError(
      "NETWORK_ERROR",
      error instanceof Error ? error.message : "Network error while calling observability API.",
      0,
    );
  } finally {
    clearTimeout(timeout);
  }
}
