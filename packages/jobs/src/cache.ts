export interface CachePort {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T, ttlSeconds: number): Promise<void>;
  del(key: string): Promise<void>;
  invalidatePrefix(prefix: string): Promise<void>;
}

interface MemoryCacheEntry {
  readonly valueJson: string;
  readonly expiresAtMs: number;
}

export class MemoryCacheStore implements CachePort {
  private readonly entries = new Map<string, MemoryCacheEntry>();

  constructor(private readonly now: () => number = Date.now) {}

  async get<T>(key: string): Promise<T | undefined> {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.now() >= entry.expiresAtMs) {
      this.entries.delete(key);
      return undefined;
    }
    return JSON.parse(entry.valueJson) as T;
  }

  async set<T>(key: string, value: T, ttlSeconds: number): Promise<void> {
    const safeTtl = Math.max(1, Math.trunc(ttlSeconds));
    this.entries.set(key, {
      valueJson: JSON.stringify(value),
      expiresAtMs: this.now() + safeTtl * 1000,
    });
  }

  async del(key: string): Promise<void> {
    this.entries.delete(key);
  }

  async invalidatePrefix(prefix: string): Promise<void> {
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
      }
    }
  }
}

export interface UpstashFetchLike {
  (
    url: string,
    init: {
      readonly method: "POST";
      readonly headers: Readonly<Record<string, string>>;
      readonly body: string;
    },
  ): Promise<{
    readonly ok: boolean;
    json(): Promise<unknown>;
  }>;
}

/** Upstash REST Redis cache compatible with Cloudflare Workers and Node.js runtimes. */
export class UpstashRedisCache implements CachePort {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly httpFetch: UpstashFetchLike;

  constructor(options: {
    readonly restUrl: string;
    readonly restToken: string;
    readonly httpFetch?: UpstashFetchLike;
  }) {
    this.baseUrl = options.restUrl.replace(/\/+$/, "");
    this.token = options.restToken;
    this.httpFetch =
      options.httpFetch ??
      ((url, init) =>
        globalThis.fetch(url, init) as Promise<{ ok: boolean; json(): Promise<unknown> }>);
  }

  private async command<T>(args: readonly (string | number)[]): Promise<T | undefined> {
    const response = await this.httpFetch(this.baseUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(args),
    });
    if (!response.ok) return undefined;
    const parsed = (await response.json()) as { readonly result?: T };
    return parsed.result;
  }

  async get<T>(key: string): Promise<T | undefined> {
    try {
      const raw = await this.command<string | null>(["GET", key]);
      if (!raw) return undefined;
      return JSON.parse(raw) as T;
    } catch {
      return undefined;
    }
  }

  async set<T>(key: string, value: T, ttlSeconds: number): Promise<void> {
    const safeTtl = Math.max(1, Math.trunc(ttlSeconds));
    try {
      await this.command(["SET", key, JSON.stringify(value), "EX", safeTtl]);
    } catch {
      // Cache failures degrade gracefully to direct database reads.
    }
  }

  async del(key: string): Promise<void> {
    try {
      await this.command(["DEL", key]);
    } catch {
      // Ignore cache delete failure.
    }
  }

  async invalidatePrefix(prefix: string): Promise<void> {
    try {
      const keys = await this.command<readonly string[]>(["KEYS", `${prefix}*`]);
      if (keys && keys.length > 0) {
        await this.command(["DEL", ...keys]);
      }
    } catch {
      // Ignore cache invalidation failure.
    }
  }
}

export interface CloudflareKvNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { readonly expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: { readonly prefix?: string; readonly cursor?: string }): Promise<{
    readonly keys: readonly { readonly name: string }[];
    readonly list_complete?: boolean;
    readonly cursor?: string;
  }>;
}

/** Native Cloudflare Workers KV cache implementing CachePort (minimum 60s KV expirationTtl). */
export class CloudflareKvCache implements CachePort {
  constructor(private readonly kv: CloudflareKvNamespaceLike) {}

  async get<T>(key: string): Promise<T | undefined> {
    try {
      const raw = await this.kv.get(key);
      if (!raw) return undefined;
      return JSON.parse(raw) as T;
    } catch {
      return undefined;
    }
  }

  async set<T>(key: string, value: T, ttlSeconds: number): Promise<void> {
    const expirationTtl = Math.max(60, Math.trunc(ttlSeconds));
    try {
      await this.kv.put(key, JSON.stringify(value), { expirationTtl });
    } catch {
      // Cache writes degrade gracefully to direct Neon/Hyperdrive reads.
    }
  }

  async del(key: string): Promise<void> {
    try {
      await this.kv.delete(key);
    } catch {
      // Ignore cache delete failure.
    }
  }

  async invalidatePrefix(prefix: string): Promise<void> {
    try {
      let cursor: string | undefined;
      do {
        const page = await this.kv.list({ prefix, ...(cursor ? { cursor } : {}) });
        for (const entry of page.keys) {
          await this.kv.delete(entry.name);
        }
        cursor = page.list_complete === false ? page.cursor : undefined;
      } while (cursor);
    } catch {
      // Ignore prefix invalidation failures.
    }
  }
}

export interface CreateEnvironmentCacheOptions {
  readonly kv?: CloudflareKvNamespaceLike;
  readonly fallback?: CachePort;
}

function isCachePort(value: unknown): value is CachePort {
  return Boolean(value && typeof value === "object" && "get" in value && "set" in value);
}

export function createEnvironmentCache(
  input?: CachePort | CreateEnvironmentCacheOptions,
): CachePort {
  const options: CreateEnvironmentCacheOptions = isCachePort(input)
    ? { fallback: input }
    : (input ?? {});

  if (options.kv) {
    return new CloudflareKvCache(options.kv);
  }

  const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (url && token) {
    return new UpstashRedisCache({ restUrl: url, restToken: token });
  }
  return options.fallback ?? new MemoryCacheStore();
}
