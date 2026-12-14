import { Buffer } from "node:buffer";
import {
  ProviderError,
  type RealtimeDatabaseNode,
  type RealtimeDatabaseProvider,
} from "@foundry/providers-core";
import { mapGoogleHttpError } from "./auth-token";
import type { FirebaseServiceContext } from "./firestore";

const MAX_RTDB_IMPORT_BYTES = 1_048_576; // 1 MiB safety bound

export function normalizeRtdbPath(
  rawPath = "",
  options: { readonly allowRoot?: boolean } = {},
): string {
  const trimmed = rawPath.trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed) {
    if (!options.allowRoot) {
      throw new ProviderError(
        "invalid_configuration",
        "A scoped Realtime Database path is required for this operation.",
        { provider: "firebase", operation: "validate Realtime Database path" },
      );
    }
    return "";
  }
  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || /[.#$[\]?\r\n]/.test(segment)) {
      throw new ProviderError(
        "invalid_configuration",
        "Realtime Database path contains forbidden characters (., $, #, [, ], ?, or traversal).",
        { provider: "firebase", operation: "validate Realtime Database path" },
      );
    }
  }
  return segments.join("/");
}

export class FirebaseRealtimeDatabaseService implements RealtimeDatabaseProvider {
  private readonly context: FirebaseServiceContext;

  constructor(context: FirebaseServiceContext) {
    this.context = context;
  }

  isConfigured(): boolean {
    return Boolean(this.context.credentials.databaseUrl);
  }

  private requireBaseUrl(): string {
    if (!this.context.credentials.databaseUrl) {
      throw new ProviderError(
        "capability_unsupported",
        "Realtime Database URL is not configured on this Firebase connection.",
        { provider: "firebase", operation: "access Realtime Database" },
      );
    }
    return this.context.credentials.databaseUrl;
  }

  private nodeUrl(path: string, query?: string): string {
    const base = this.requireBaseUrl();
    const encodedPath = path
      ? `/${path
          .split("/")
          .map((segment) => encodeURIComponent(segment))
          .join("/")}`
      : "";
    return `${base}${encodedPath}.json${query ? `?${query}` : ""}`;
  }

  async readNode(
    path = "",
    options: { readonly shallow?: boolean } = {},
  ): Promise<RealtimeDatabaseNode> {
    const normalized = normalizeRtdbPath(path, { allowRoot: true });
    const accessToken = await this.context.tokenManager.getAccessToken();
    const url = this.nodeUrl(normalized, options.shallow ? "shallow=true" : undefined);
    const response = await this.context.client.request(url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${accessToken}`,
      },
    });
    if (response.status < 200 || response.status >= 300) {
      const errorText = response.text ? await response.text() : undefined;
      throw mapGoogleHttpError(
        response.status,
        `read Realtime Database path /${normalized}`,
        errorText,
      );
    }

    const value = await response.json();
    const shallowKeys =
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.keys(value as Record<string, unknown>).sort()
        : undefined;

    return {
      path: normalized ? `/${normalized}` : "/",
      value,
      ...(shallowKeys ? { shallowKeys } : {}),
    };
  }

  async writeNode(input: {
    readonly path: string;
    readonly value: unknown;
    readonly merge?: boolean;
  }): Promise<RealtimeDatabaseNode> {
    const normalized = normalizeRtdbPath(input.path, { allowRoot: true });
    if (
      input.merge &&
      (!input.value || typeof input.value !== "object" || Array.isArray(input.value))
    ) {
      throw new ProviderError(
        "invalid_configuration",
        "Realtime Database merge writes require a JSON object payload.",
        { provider: "firebase", operation: "merge Realtime Database node" },
      );
    }

    const accessToken = await this.context.tokenManager.getAccessToken();
    const url = this.nodeUrl(normalized);
    const response = await this.context.client.request(url, {
      method: input.merge ? "PATCH" : "PUT",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(input.value === undefined ? null : input.value),
    });
    if (response.status < 200 || response.status >= 300) {
      const errorText = response.text ? await response.text() : undefined;
      throw mapGoogleHttpError(
        response.status,
        `write Realtime Database path /${normalized}`,
        errorText,
      );
    }

    const written = await response.json();
    return {
      path: normalized ? `/${normalized}` : "/",
      value: written,
    };
  }

  async deleteNode(path: string): Promise<{ readonly deleted: true; readonly path: string }> {
    const normalized = normalizeRtdbPath(path, { allowRoot: false });
    const accessToken = await this.context.tokenManager.getAccessToken();
    const response = await this.context.client.request(this.nodeUrl(normalized), {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${accessToken}`,
      },
    });
    if (response.status < 200 || response.status >= 300) {
      const errorText = response.text ? await response.text() : undefined;
      throw mapGoogleHttpError(
        response.status,
        `delete Realtime Database node /${normalized}`,
        errorText,
      );
    }
    return { deleted: true, path: `/${normalized}` };
  }

  async exportJson(path = ""): Promise<string> {
    const node = await this.readNode(path, { shallow: false });
    return JSON.stringify(node.value, null, 2);
  }

  async importJson(input: {
    readonly path: string;
    readonly jsonText: string;
  }): Promise<{ readonly path: string; readonly importedBytes: number }> {
    const byteLength = Buffer.byteLength(input.jsonText, "utf8");
    if (byteLength === 0 || byteLength > MAX_RTDB_IMPORT_BYTES) {
      throw new ProviderError(
        "invalid_configuration",
        "Realtime Database JSON import must be between 1 byte and 1 MiB.",
        { provider: "firebase", operation: "import Realtime Database JSON" },
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(input.jsonText);
    } catch {
      throw new ProviderError(
        "invalid_configuration",
        "Realtime Database import payload must be valid JSON.",
        { provider: "firebase", operation: "import Realtime Database JSON" },
      );
    }

    const result = await this.writeNode({ path: input.path, value: parsed, merge: false });
    return { path: result.path, importedBytes: byteLength };
  }
}
