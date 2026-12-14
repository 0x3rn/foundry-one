import { randomUUID } from "node:crypto";
import { WebhookUrlValidationError } from "@foundry/analytics";
import { AuthConfigurationError, type AuthenticatedPrincipal } from "@foundry/auth";
import {
  AlertRuleNotFoundError,
  PrismaAlertStore,
  PrismaAuditLogWriter,
  type PrismaClient,
} from "@foundry/database";
import {
  AuthorizationError,
  executeAuthorizedWorkspaceAction,
  FixedWindowRateLimiter,
  RateLimitError,
  WorkspaceScopeError,
} from "@foundry/security";
import { AlertsSearchValidationError, parseAlertsPostRequest } from "@/lib/alerts-search";
import {
  createRequestAuth,
  createRequestRateLimiter,
  getFoundryCloudflareContext,
} from "@/lib/cloudflare-runtime";

const alertsRateLimiter = new FixedWindowRateLimiter(60, 60_000);

function errorResponse(code: string, message: string, status: number): Response {
  return Response.json({ error: { code, message } }, { status });
}

function requestId(request: Request): string {
  const supplied = request.headers.get("x-request-id")?.trim();
  return supplied && supplied.length <= 128 ? supplied : randomUUID();
}

async function resolveWorkspaceMembership(
  request: Request,
  cfEnv?: Partial<CloudflareEnv>,
  requestedWorkspaceId?: string,
) {
  const { auth, database } = createRequestAuth(cfEnv);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    return {
      database,
      error: errorResponse("UNAUTHENTICATED", "A valid session is required.", 401),
    } as const;
  }
  const membership = await database.workspaceMember.findFirst({
    where: {
      userId: session.user.id,
      ...(requestedWorkspaceId ? { workspaceId: requestedWorkspaceId } : {}),
    },
    orderBy: { createdAt: "asc" },
    select: {
      workspaceId: true,
      role: true,
      workspace: { select: { id: true, name: true, organizationId: true } },
    },
  });
  if (!membership) {
    return {
      database,
      error: errorResponse("FORBIDDEN", "You cannot access this workspace.", 403),
    } as const;
  }
  const principal: AuthenticatedPrincipal = {
    userId: session.user.id,
    organizationId: membership.workspace.organizationId,
    workspaceId: membership.workspaceId,
    role: membership.role,
  };
  return { database, session, membership, principal } as const;
}

function handleError(error: unknown, forbiddenMessage: string): Response {
  if (error instanceof AuthConfigurationError) return errorResponse(error.code, error.message, 503);
  if (error instanceof AlertsSearchValidationError || error instanceof WebhookUrlValidationError) {
    return errorResponse(error.code, error.message, 400);
  }
  if (error instanceof AlertRuleNotFoundError) return errorResponse(error.code, error.message, 404);
  if (error instanceof AuthorizationError || error instanceof WorkspaceScopeError) {
    return errorResponse("FORBIDDEN", forbiddenMessage, 403);
  }
  if (error instanceof RateLimitError) {
    return new Response(JSON.stringify({ error: { code: error.code, message: error.message } }), {
      status: 429,
      headers: {
        "Content-Type": "application/json",
        "Retry-After": String(Math.ceil(error.retryAfterMs / 1000)),
      },
    });
  }
  return errorResponse("ALERTS_ERROR", "Unable to process alerts request.", 500);
}

export async function GET(request: Request): Promise<Response> {
  let database: PrismaClient | undefined;

  try {
    const url = new URL(request.url);
    const workspaceId = url.searchParams.get("workspaceId")?.trim() || undefined;
    const cf = await getFoundryCloudflareContext();
    const resolved = await resolveWorkspaceMembership(request, cf.env, workspaceId);
    database = resolved.database;
    if ("error" in resolved && resolved.error) return resolved.error;

    const { membership, principal } = resolved;
    const store = new PrismaAlertStore(database!);
    const audit = new PrismaAuditLogWriter(database!);

    const data = await executeAuthorizedWorkspaceAction(
      {
        principal,
        workspaceId: membership.workspaceId,
        permission: "analytics.read",
        action: "alerts.list.read",
        resourceType: "alert",
        resourceId: membership.workspaceId,
        requestId: requestId(request),
        rateLimiter: createRequestRateLimiter(cf.env, "api", alertsRateLimiter),
        rateLimitKey: `${membership.workspaceId}:${resolved.session.user.id}`,
        execute: async () => {
          const [rules, notifications, projects] = await Promise.all([
            store.listRules(membership.workspaceId),
            store.listNotifications(membership.workspaceId, 50),
            database!.project.findMany({
              where: { workspaceId: membership.workspaceId },
              select: { id: true, name: true, environment: true },
              orderBy: { name: "asc" },
            }),
          ]);
          return {
            workspace: {
              id: membership.workspace.id,
              name: membership.workspace.name,
              actorRole: membership.role,
            },
            projects,
            rules,
            notifications,
          };
        },
      },
      audit,
    );

    return Response.json({ data });
  } catch (error) {
    return handleError(error, "You do not have permission to view workspace alerts.");
  } finally {
    await database?.$disconnect();
  }
}

export async function POST(request: Request): Promise<Response> {
  let database: PrismaClient | undefined;

  try {
    const parsed = await parseAlertsPostRequest(request);
    const cf = await getFoundryCloudflareContext();
    const resolved = await resolveWorkspaceMembership(request, cf.env, parsed.workspaceId);
    database = resolved.database;
    if ("error" in resolved && resolved.error) return resolved.error;

    const { membership, principal } = resolved;
    const store = new PrismaAlertStore(database!);
    const audit = new PrismaAuditLogWriter(database!);

    const permission =
      parsed.operation === "acknowledge-notification" ? "project.view" : "project.manage";

    const data = await executeAuthorizedWorkspaceAction(
      {
        principal,
        workspaceId: membership.workspaceId,
        permission,
        action: `alerts.${parsed.operation}`,
        resourceType: "alert",
        resourceId:
          parsed.operation === "acknowledge-notification"
            ? parsed.notificationId
            : membership.workspaceId,
        requestId: requestId(request),
        rateLimiter: createRequestRateLimiter(cf.env, "api", alertsRateLimiter),
        rateLimitKey: `${membership.workspaceId}:${resolved.session.user.id}`,
        execute: async () => {
          if (parsed.operation === "acknowledge-notification") {
            await store.acknowledgeNotification(membership.workspaceId, parsed.notificationId);
            return { acknowledged: true };
          }
          if (parsed.operation === "evaluate-rules") {
            const evaluation = await store.evaluateAndDispatch(membership.workspaceId, {
              emailSender: cf.env.EMAIL,
              emailFrom: cf.env.FOUNDRY_EMAIL_FROM,
              queueProducer: cf.env.FOUNDRY_EVENTS_QUEUE,
            });
            return { evaluation };
          }
          if (parsed.projectId) {
            const project = await database!.project.findFirst({
              where: { id: parsed.projectId, workspaceId: membership.workspaceId },
              select: { id: true },
            });
            if (!project) throw new WorkspaceScopeError(membership.workspaceId);
          }
          const rule = await store.createRule({
            workspaceId: membership.workspaceId,
            ...(parsed.projectId ? { projectId: parsed.projectId } : {}),
            createdById: resolved.session.user.id,
            name: parsed.name,
            severity: parsed.severity,
            condition: parsed.condition,
          });
          return { rule };
        },
      },
      audit,
    );

    return Response.json({ data });
  } catch (error) {
    return handleError(error, "You do not have permission to manage workspace alerts.");
  } finally {
    await database?.$disconnect();
  }
}

export async function PATCH(request: Request): Promise<Response> {
  let database: PrismaClient | undefined;

  try {
    const body = (await request.json()) as {
      readonly workspaceId?: string;
      readonly alertId?: string;
      readonly enabled?: boolean;
    };
    if (!body?.alertId || typeof body.enabled !== "boolean") {
      throw new AlertsSearchValidationError("alertId and boolean enabled are required.");
    }
    const cf = await getFoundryCloudflareContext();
    const resolved = await resolveWorkspaceMembership(request, cf.env, body.workspaceId);
    database = resolved.database;
    if ("error" in resolved && resolved.error) return resolved.error;

    const { membership, principal } = resolved;
    const store = new PrismaAlertStore(database!);
    const audit = new PrismaAuditLogWriter(database!);

    const data = await executeAuthorizedWorkspaceAction(
      {
        principal,
        workspaceId: membership.workspaceId,
        permission: "project.manage",
        action: "alerts.toggle",
        resourceType: "alert",
        resourceId: body.alertId,
        requestId: requestId(request),
        rateLimiter: createRequestRateLimiter(cf.env, "api", alertsRateLimiter),
        rateLimitKey: `${membership.workspaceId}:${resolved.session.user.id}`,
        execute: async () => {
          const rule = await store.toggleRule(membership.workspaceId, body.alertId!, body.enabled!);
          return { rule };
        },
      },
      audit,
    );

    return Response.json({ data });
  } catch (error) {
    return handleError(error, "You do not have permission to toggle alert rules.");
  } finally {
    await database?.$disconnect();
  }
}

export async function DELETE(request: Request): Promise<Response> {
  let database: PrismaClient | undefined;

  try {
    const url = new URL(request.url);
    const alertId = url.searchParams.get("alertId")?.trim();
    const workspaceId = url.searchParams.get("workspaceId")?.trim() || undefined;
    if (!alertId) {
      throw new AlertsSearchValidationError("alertId is required.");
    }
    const cf = await getFoundryCloudflareContext();
    const resolved = await resolveWorkspaceMembership(request, cf.env, workspaceId);
    database = resolved.database;
    if ("error" in resolved && resolved.error) return resolved.error;

    const { membership, principal } = resolved;
    const store = new PrismaAlertStore(database!);
    const audit = new PrismaAuditLogWriter(database!);

    const data = await executeAuthorizedWorkspaceAction(
      {
        principal,
        workspaceId: membership.workspaceId,
        permission: "project.manage",
        action: "alerts.delete",
        resourceType: "alert",
        resourceId: alertId,
        requestId: requestId(request),
        rateLimiter: createRequestRateLimiter(cf.env, "api", alertsRateLimiter),
        rateLimitKey: `${membership.workspaceId}:${resolved.session.user.id}`,
        execute: async () => {
          await store.deleteRule(membership.workspaceId, alertId);
          return { deleted: true, alertId };
        },
      },
      audit,
    );

    return Response.json({ data });
  } catch (error) {
    return handleError(error, "You do not have permission to delete alert rules.");
  } finally {
    await database?.$disconnect();
  }
}
