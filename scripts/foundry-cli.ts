export interface CliHttpResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}

export type CliFetchLike = (
  url: string,
  init: {
    readonly method: "GET" | "POST" | "DELETE";
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: string;
  },
) => Promise<CliHttpResponse>;

export interface CliRunOptions {
  readonly apiBaseUrl: string;
  readonly apiToken: string;
  readonly httpFetch?: CliFetchLike;
}

export interface CliRunResult {
  readonly exitCode: number;
  readonly output: unknown;
}

function defaultFetch(
  url: string,
  init: {
    readonly method: "GET" | "POST" | "DELETE";
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: string;
  },
): Promise<CliHttpResponse> {
  return globalThis.fetch(url, init).then((response) => ({
    ok: response.ok,
    status: response.status,
    json: () => response.json(),
  }));
}

export async function runFoundryCli(
  argv: readonly string[],
  options: CliRunOptions,
): Promise<CliRunResult> {
  if (!options.apiToken.trim()) {
    return { exitCode: 1, output: { error: "FOUNDRY_API_TOKEN is required." } };
  }
  const baseUrl = options.apiBaseUrl.replace(/\/+$/, "");
  const httpFetch = options.httpFetch ?? defaultFetch;
  const headers = {
    authorization: `Bearer ${options.apiToken}`,
    "content-type": "application/json",
  };

  const [command, subcommand, ...rest] = argv;
  if (command === "projects") {
    const res = await httpFetch(`${baseUrl}/api/v1/projects`, { method: "GET", headers });
    return { exitCode: res.ok ? 0 : 1, output: await res.json() };
  }

  if (command === "inspect" && subcommand) {
    const res = await httpFetch(
      `${baseUrl}/api/v1/projects/${encodeURIComponent(subcommand)}/health`,
      { method: "GET", headers },
    );
    return { exitCode: res.ok ? 0 : 1, output: await res.json() };
  }

  if (command === "security" && subcommand === "scan" && rest[0]) {
    const res = await httpFetch(
      `${baseUrl}/api/v1/projects/${encodeURIComponent(rest[0])}/security`,
      { method: "POST", headers, body: JSON.stringify({}) },
    );
    return { exitCode: res.ok ? 0 : 1, output: await res.json() };
  }

  if (command === "secrets" && subcommand === "list" && rest[0]) {
    const res = await httpFetch(
      `${baseUrl}/api/v1/projects/${encodeURIComponent(rest[0])}/secrets`,
      { method: "GET", headers },
    );
    return { exitCode: res.ok ? 0 : 1, output: await res.json() };
  }

  if (command === "secrets" && subcommand === "set" && rest[0] && rest[1] && rest[2]) {
    const res = await httpFetch(
      `${baseUrl}/api/v1/projects/${encodeURIComponent(rest[0])}/secrets`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ name: rest[1], value: rest[2] }),
      },
    );
    return { exitCode: res.ok ? 0 : 1, output: await res.json() };
  }

  return {
    exitCode: 1,
    output: {
      error:
        "Usage: foundry <projects | inspect <projectId> | security scan <projectId> | secrets list <projectId> | secrets set <projectId> <NAME> <VALUE>>",
    },
  };
}
