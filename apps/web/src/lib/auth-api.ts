export interface AuthApiResponse<T> {
  readonly data?: T;
  readonly error?: { readonly code?: string; readonly message?: string };
}

interface AuthFetchResponse {
  readonly status: number;
  text(): Promise<string>;
}

export type AuthApiFetcher = (input: string, init?: RequestInit) => Promise<AuthFetchResponse>;

export function parseAuthApiResponse<T>(status: number, bodyText: string): T {
  let body: AuthApiResponse<T>;
  try {
    body = JSON.parse(bodyText) as AuthApiResponse<T>;
  } catch {
    throw new Error(
      status >= 200 && status < 300
        ? "The authentication endpoint returned an invalid response."
        : "The authentication request failed.",
    );
  }

  if (status < 200 || status >= 300 || body.data === undefined) {
    throw new Error(body.error?.message ?? "Authentication request failed.");
  }
  return body.data;
}

export async function fetchAuthApi<T>(
  url: string,
  init: RequestInit = {},
  fetcher: AuthApiFetcher = globalThis.fetch,
  timeoutMs = 15_000,
): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetcher(url, {
      ...init,
      headers: {
        Accept: "application/json",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
      signal: controller.signal,
    });
    return parseAuthApiResponse<T>(response.status, await response.text());
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error(
        "The authentication request timed out. Check the Supabase connection and try again.",
      );
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
