import { PrismaProviderConnectionStore } from "@foundry/database";
import { createKeyringFromEnvironment, CredentialVault } from "@foundry/encryption";
import { ProviderError, ProviderLifecycle, type SecretsProvider } from "@foundry/providers-core";
import { createProviderFromConnection } from "@/lib/provider-factory";
import { authenticatePublicApiRequest, publicApiError } from "@/lib/public-api-auth";

async function resolveSecretsProvider(
  projectId: string,
  database: ReturnType<typeof import("@foundry/database").createDatabaseClient>,
): Promise<
  | { readonly lifecycle: ProviderLifecycle; readonly service: SecretsProvider }
  | { readonly error: Response }
> {
  const conn = await database.providerConnection.findFirst({
    where: { projectId },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  if (!conn)
    return {
      error: publicApiError("CONNECTION_NOT_FOUND", "No provider connection found.", 404),
    };
  const store = new PrismaProviderConnectionStore(database);
  const stored = await store.findById(conn.id);
  if (!stored)
    return {
      error: publicApiError("CONNECTION_NOT_FOUND", "Provider connection unavailable.", 404),
    };
  const vault = new CredentialVault(createKeyringFromEnvironment());
  const provider = await createProviderFromConnection({
    provider: stored.provider,
    credentials: vault.decrypt(stored.credential),
  });
  const lifecycle = new ProviderLifecycle(provider);
  await lifecycle.connect();
  const service = provider.services.secrets;
  if (!service) {
    await lifecycle.close();
    return {
      error: publicApiError(
        "UNSUPPORTED_CAPABILITY",
        "Provider-backed secret management is unavailable on this connection.",
        422,
      ),
    };
  }
  return { lifecycle, service };
}

export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  const { projectId } = await context.params;
  const auth = await authenticatePublicApiRequest({
    request,
    requiredScope: "secrets:read",
    projectId,
    action: "public_api.secrets.list",
    resourceType: "secret",
  });
  if ("error" in auth) return auth.error;

  let lifecycle: ProviderLifecycle | undefined;
  try {
    const resolved = await resolveSecretsProvider(projectId, auth.context.database);
    if ("error" in resolved) return resolved.error;
    lifecycle = resolved.lifecycle;
    const secrets = await resolved.service.listSecrets();
    return Response.json({
      data: { apiVersion: "v1", projectId, writeOnly: true, secrets },
    });
  } catch (error) {
    if (error instanceof ProviderError) {
      return publicApiError(
        error.code,
        error.message,
        error.code === "capability_unsupported"
          ? 422
          : error.code === "permission_missing"
            ? 403
            : 400,
      );
    }
    throw error;
  } finally {
    await lifecycle?.close();
    await auth.context.database.$disconnect();
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  const { projectId } = await context.params;
  const auth = await authenticatePublicApiRequest({
    request,
    requiredScope: "secrets:write",
    projectId,
    action: "public_api.secrets.set",
    resourceType: "secret",
  });
  if ("error" in auth) return auth.error;

  let lifecycle: ProviderLifecycle | undefined;
  try {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return publicApiError("INVALID_JSON", "Request body must be valid JSON.", 400);
    }
    const record =
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : null;
    const name = typeof record?.name === "string" ? record.name : "";
    const value = typeof record?.value === "string" ? record.value : "";
    if (!name.trim() || !value) {
      return publicApiError("INVALID_INPUT", "Both secret name and value are required.", 400);
    }

    const resolved = await resolveSecretsProvider(projectId, auth.context.database);
    if ("error" in resolved) return resolved.error;
    lifecycle = resolved.lifecycle;
    const secret = await resolved.service.setSecret({ name, value });
    return Response.json({ data: { apiVersion: "v1", projectId, secret } }, { status: 201 });
  } catch (error) {
    if (error instanceof ProviderError) {
      return publicApiError(
        error.code,
        error.message,
        error.code === "capability_unsupported"
          ? 422
          : error.code === "permission_missing"
            ? 403
            : 400,
      );
    }
    throw error;
  } finally {
    await lifecycle?.close();
    await auth.context.database.$disconnect();
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  const { projectId } = await context.params;
  const auth = await authenticatePublicApiRequest({
    request,
    requiredScope: "secrets:write",
    projectId,
    action: "public_api.secrets.delete",
    resourceType: "secret",
  });
  if ("error" in auth) return auth.error;

  let lifecycle: ProviderLifecycle | undefined;
  try {
    const url = new URL(request.url);
    const name = url.searchParams.get("name")?.trim() ?? "";
    if (!name) {
      return publicApiError("INVALID_INPUT", "name query parameter is required.", 400);
    }
    const resolved = await resolveSecretsProvider(projectId, auth.context.database);
    if ("error" in resolved) return resolved.error;
    lifecycle = resolved.lifecycle;
    const result = await resolved.service.deleteSecret(name);
    return Response.json({ data: { apiVersion: "v1", projectId, ...result } });
  } catch (error) {
    if (error instanceof ProviderError) {
      return publicApiError(
        error.code,
        error.message,
        error.code === "capability_unsupported"
          ? 422
          : error.code === "permission_missing"
            ? 403
            : 400,
      );
    }
    throw error;
  } finally {
    await lifecycle?.close();
    await auth.context.database.$disconnect();
  }
}
