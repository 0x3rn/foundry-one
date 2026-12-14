declare module "cloudflare:workers" {
  export interface WorkflowEvent<T = unknown> {
    readonly payload: T;
    readonly timestamp: Date;
    readonly instanceId: string;
  }

  export interface WorkflowStepConfig {
    readonly retries?: {
      readonly limit: number;
      readonly delay: string | number;
      readonly backoff?: "constant" | "linear" | "exponential";
    };
    readonly timeout?: string | number;
  }

  export interface WorkflowStep {
    do<T>(name: string, callback: () => Promise<T>): Promise<T>;
    do<T>(name: string, config: WorkflowStepConfig, callback: () => Promise<T>): Promise<T>;
    sleep(name: string, duration: string | number): Promise<void>;
  }

  export class WorkflowEntrypoint<TEnv = CloudflareEnv, TParams = unknown> {
    protected readonly env: TEnv;
    protected readonly ctx: ExecutionContext;
    run(event: WorkflowEvent<TParams>, step: WorkflowStep): Promise<unknown>;
  }
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

interface ScheduledController {
  readonly cron: string;
  readonly scheduledTime: number;
  noRetry(): void;
}

interface Message<Body = unknown> {
  readonly id: string;
  readonly timestamp: Date;
  readonly body: Body;
  ack(): void;
  retry(): void;
}

interface MessageBatch<Body = unknown> {
  readonly queue: string;
  readonly messages: readonly Message<Body>[];
  ackAll(): void;
  retryAll(): void;
}

interface R2Bucket {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<unknown>;
  delete(key: string | string[]): Promise<void>;
}

interface FoundryWorkflowBindingLike<TParams = unknown> {
  create(options?: {
    readonly id?: string;
    readonly params?: TParams;
  }): Promise<{ readonly id: string }>;
}

interface CloudflareEnv {
  HYPERDRIVE?: { readonly connectionString: string };
  FOUNDRY_CACHE?: {
    get(key: string): Promise<string | null>;
    put(key: string, value: string, options?: { readonly expirationTtl?: number }): Promise<void>;
    delete(key: string): Promise<void>;
    list(options?: { readonly prefix?: string; readonly cursor?: string }): Promise<{
      readonly keys: readonly { readonly name: string }[];
      readonly list_complete?: boolean;
      readonly cursor?: string;
    }>;
  };
  AI?: {
    run(
      model: string,
      inputs: Readonly<Record<string, unknown>>,
      options?: { readonly gateway?: { readonly id: string } },
    ): Promise<unknown>;
  };
  EMAIL?: {
    send(message: {
      readonly from: string;
      readonly to: string;
      readonly subject: string;
      readonly text: string;
      readonly html?: string;
    }): Promise<unknown>;
  };
  FOUNDRY_EVENTS_QUEUE?: {
    send(body: unknown): Promise<void>;
  };
  API_RATE_LIMITER?: {
    limit(options: { readonly key: string }): Promise<{ readonly success: boolean }>;
  };
  SQL_RATE_LIMITER?: {
    limit(options: { readonly key: string }): Promise<{ readonly success: boolean }>;
  };
  FOUNDRY_JOBS_WORKFLOW?: FoundryWorkflowBindingLike<{
    readonly cron: string;
    readonly tasks: readonly string[];
  }>;
  FOUNDRY_EXPORTS?: R2Bucket;
  FOUNDRY_EMAIL_FROM?: string;
  CLOUDFLARE_AI_MODEL?: string;
  CLOUDFLARE_AI_GATEWAY_ID?: string;
  DATABASE_URL?: string;
  BETTER_AUTH_SECRET?: string;
  FOUNDRY_ENCRYPTION_KEYS?: string;
  FOUNDRY_CREDENTIAL_KEY?: string;
}
