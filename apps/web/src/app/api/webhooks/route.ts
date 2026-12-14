import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  ALL_WEBHOOK_EVENTS,
  deliverFoundryWebhook,
  WebhookUrlValidationError,
  type FoundryWebhookEventType,
} from "@foundry/analytics";
import { AuthConfigurationError, getAuth, type AuthenticatedPrincipal } from "@foundry/auth";
import { createDatabaseClient, PrismaAuditLogWriter, PrismaWebhookStore } from "@foundry/database";
import {
  AuthorizationError,
  executeAuthorizedWorkspaceAction,
  FixedWindowRateLimiter,
  RateLimitError,
} from "@foundry/security";

const webhookRateLimiter = new FixedWindowRateLimiter(30, 60_000);

function errorResponse(code: string, message: string, status: number): Response {
  return Response.json({ error: { code, message } }, { status });
}

function requestId(request: Request): string {
  return request.headers.get("x-request-id")?.trim() || randomUUID();
}

export async function GET(request: Request): Promise<Response> {
  let database: ReturnType<typeof createDatabaseClient> | undefined;
  try {
    const session = await getAuth().api.getSession({ headers: request.headers });
    if (!session) return errorResponse("UNAUTHENTICATED", "A valid session is required.", 401);
    const url = new URL(request.url);
    const requestedWorkspaceId = url.searchParams.get("workspaceId")?.trim();

    const client = createDatabaseClient();
    database = client;
    const membership = await client.workspaceMember.findFirst({
      where: {
        userId: session.user.id,
        ...(requestedWorkspaceId ? { workspaceId: requestedWorkspaceId } : {}),
      },
      orderBy: { createdAt: "asc" },
      select: { workspaceId: true, role: true, workspace: { select: { organizationId: true } } },
    });
    if (!membership) return errorResponse("FORBIDDEN", "Workspace membership required.", 403);

    const principal: AuthenticatedPrincipal = {
      userId: session.user.id,
      organizationId: membership.workspace.organizationId,
      workspaceId: membership.workspaceId,
      role: membership.role,
    };
    const store = new PrismaWebhookStore(client);
    const audit = new PrismaAuditLogWriter(client);

    const data = await executeAuthorizedWorkspaceAction(
      {
        principal,
        workspaceId: membership.workspaceId,
        permission: "workspace.manage",
        action: "webhook.list",
        resourceType: "webhook",
        requestId: requestId(request),
        rateLimiter: webhookRateLimiter,
        rateLimitKey: `${membership.workspaceId}:${session.user.id}`,
        execute: async () => ({
          webhooks: await store.listWebhooks(membership.workspaceId),
          supportedEvents: ALL_WEBHOOK_EVENTS,
        }),
      },
      audit,
    );
    return Response.json({ data });
  } catch (error) {
    if (error instanceof AuthConfigurationError)
      return errorResponse(error.code, error.message, 503);
    if (error instanceof AuthorizationError) {
      return errorResponse("FORBIDDEN", "Only workspace admins/owners can manage webhooks.", 403);
    }
    if (error instanceof RateLimitError) return errorResponse(error.code, error.message, 429);
    throw error;
  } finally {
    await database?.$disconnect();
  }
}

export async function POST(request: Request): Promise<Response> {
  let database: ReturnType<typeof createDatabaseClient> | undefined;
  try {
    const session = await getAuth().api.getSession({ headers: request.headers });
    if (!session) return errorResponse("UNAUTHENTICATED", "A valid session is required.", 401);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") {
      return errorResponse("INVALID_INPUT", "JSON body is required.", 400);
    }

    const operation = typeof body.operation === "string" ? body.operation : "create";
    const requestedWorkspaceId =
      typeof body.workspaceId === "string" ? body.workspaceId.trim() : undefined;

    const client = createDatabaseClient();
    database = client;
    const membership = await client.workspaceMember.findFirst({
      where: {
        userId: session.user.id,
        ...(requestedWorkspaceId ? { workspaceId: requestedWorkspaceId } : {}),
      },
      orderBy: { createdAt: "asc" },
      select: { workspaceId: true, role: true, workspace: { select: { organizationId: true } } },
    });
    if (!membership) return errorResponse("FORBIDDEN", "Workspace membership required.", 403);

    const principal: AuthenticatedPrincipal = {
      userId: session.user.id,
      organizationId: membership.workspace.organizationId,
      workspaceId: membership.workspaceId,
      role: membership.role,
    };
    const store = new PrismaWebhookStore(client);
    const audit = new PrismaAuditLogWriter(client);

    if (operation === "test") {
      const url = typeof body.url === "string" ? body.url : "";
      const eventType = (
        typeof body.eventType === "string" ? body.eventType : "project.connected"
      ) as FoundryWebhookEventType;
      const secret =
        typeof body.signingSecret === "string" && body.signingSecret.trim()
          ? body.signingSecret.trim()
          : randomBytes(16).toString("hex");
      const delivery = await executeAuthorizedWorkspaceAction(
        {
          principal,
          workspaceId: membership.workspaceId,
          permission: "workspace.manage",
          action: "webhook.test",
          resourceType: "webhook",
          requestId: requestId(request),
          rateLimiter: webhookRateLimiter,
          rateLimitKey: `${membership.workspaceId}:${session.user.id}`,
          execute: () =>
            deliverFoundryWebhook({
              webhookUrl: url,
              signingSecret: secret,
              eventType,
              deliveryId: randomUUID(),
              workspaceId: membership.workspaceId,
              data: { test: true, triggeredBy: session.user.id },
            }),
        },
        audit,
      );
      return Response.json({ data: { delivery } });
    }

    const name = typeof body.name === "string" ? body.name.trim() : "";
    const url = typeof body.url === "string" ? body.url.trim() : "";
    const rawEvents = Array.isArray(body.events) ? body.events : [];
    const validEventSet = new Set<string>(ALL_WEBHOOK_EVENTS);
    const events = rawEvents.filter(
      (e): e is FoundryWebhookEventType => typeof e === "string" && validEventSet.has(e),
    );
    if (!name || !url || events.length === 0) {
      return errorResponse(
        "INVALID_INPUT",
        "Webhook name, HTTPS url, and at least one valid event are required.",
        400,
      );
    }

    const signingSecret = `whsec_${randomBytes(24).toString("hex")}`;
    const signingSecretDigest = createHash("sha256").update(signingSecret).digest("hex");

    const webhook = await executeAuthorizedWorkspaceAction(
      {
        principal,
        workspaceId: membership.workspaceId,
        permission: "workspace.manage",
        action: "webhook.create",
        resourceType: "webhook",
        requestId: requestId(request),
        rateLimiter: webhookRateLimiter,
        rateLimitKey: `${membership.workspaceId}:${session.user.id}`,
        execute: () =>
          store.createWebhook({
            workspaceId: membership.workspaceId,
            name,
            url,
            events,
            signingSecretDigest,
          }),
      },
      audit,
    );

    return Response.json({ data: { webhook, signingSecret } }, { status: 201 });
  } catch (error) {
    if (error instanceof WebhookUrlValidationError) {
      return errorResponse(error.code, error.message, 400);
    }
    if (error instanceof AuthConfigurationError)
      return errorResponse(error.code, error.message, 503);
    if (error instanceof AuthorizationError) {
      return errorResponse("FORBIDDEN", "Only workspace admins/owners can create webhooks.", 403);
    }
    if (error instanceof RateLimitError) return errorResponse(error.code, error.message, 429);
    throw error;
  } finally {
    await database?.$disconnect();
  }
}

export async function DELETE(request: Request): Promise<Response> {
  let database: ReturnType<typeof createDatabaseClient> | undefined;
  try {
    const session = await getAuth().api.getSession({ headers: request.headers });
    if (!session) return errorResponse("UNAUTHENTICATED", "A valid session is required.", 401);
    const url = new URL(request.url);
    const webhookId = url.searchParams.get("webhookId")?.trim() ?? "";
    const requestedWorkspaceId = url.searchParams.get("workspaceId")?.trim();
    if (!webhookId) return errorResponse("INVALID_INPUT", "webhookId is required.", 400);

    const client = createDatabaseClient();
    database = client;
    const membership = await client.workspaceMember.findFirst({
      where: {
        userId: session.user.id,
        ...(requestedWorkspaceId ? { workspaceId: requestedWorkspaceId } : {}),
      },
      orderBy: { createdAt: "asc" },
      select: { workspaceId: true, role: true, workspace: { select: { organizationId: true } } },
    });
    if (!membership) return errorResponse("FORBIDDEN", "Workspace membership required.", 403);

    const principal: AuthenticatedPrincipal = {
      userId: session.user.id,
      organizationId: membership.workspace.organizationId,
      workspaceId: membership.workspaceId,
      role: membership.role,
    };
    const store = new PrismaWebhookStore(client);
    const audit = new PrismaAuditLogWriter(client);

    const deleted = await executeAuthorizedWorkspaceAction(
      {
        principal,
        workspaceId: membership.workspaceId,
        permission: "workspace.manage",
        action: "webhook.delete",
        resourceType: "webhook",
        resourceId: webhookId,
        requestId: requestId(request),
        rateLimiter: webhookRateLimiter,
        rateLimitKey: `${membership.workspaceId}:${session.user.id}`,
        execute: () => store.deleteWebhook(membership.workspaceId, webhookId),
      },
      audit,
    );
    if (!deleted) return errorResponse("NOT_FOUND", "Webhook not found.", 404);
    return Response.json({ data: { deleted: true, webhookId } });
  } catch (error) {
    if (error instanceof AuthConfigurationError)
      return errorResponse(error.code, error.message, 503);
    if (error instanceof AuthorizationError) {
      return errorResponse("FORBIDDEN", "Only workspace admins/owners can delete webhooks.", 403);
    }
    if (error instanceof RateLimitError) return errorResponse(error.code, error.message, 429);
    throw error;
  } finally {
    await database?.$disconnect();
  }
}
