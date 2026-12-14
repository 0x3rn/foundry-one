import { PrismaProviderConnectionStore } from "@foundry/database";
import { createKeyringFromEnvironment, CredentialVault } from "@foundry/encryption";
import { ProviderLifecycle } from "@foundry/providers-core";
import { createProviderFromConnection } from "@/lib/provider-factory";
import { authenticatePublicApiRequest, publicApiError } from "@/lib/public-api-auth";

export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  const { projectId } = await context.params;
  const auth = await authenticatePublicApiRequest({
    request,
    requiredScope: "health:read",
    projectId,
    action: "public_api.health.read",
    resourceType: "provider_connection",
  });
  if ("error" in auth) return auth.error;

  let lifecycle: ProviderLifecycle | undefined;
  try {
    const { database } = auth.context;
    const connection = await database.providerConnection.findFirst({
      where: { projectId },
      orderBy: { createdAt: "asc" },
      select: { id: true, provider: true, status: true },
    });
    if (!connection) {
      return publicApiError(
        "CONNECTION_NOT_FOUND",
        "No provider connection exists for this project.",
        404,
      );
    }
    const store = new PrismaProviderConnectionStore(database);
    const stored = await store.findById(connection.id);
    if (!stored) {
      return publicApiError("CONNECTION_NOT_FOUND", "Provider connection unavailable.", 404);
    }

    const vault = new CredentialVault(createKeyringFromEnvironment());
    const credentials = vault.decrypt(stored.credential);
    const provider = await createProviderFromConnection({
      provider: stored.provider,
      credentials,
    });
    lifecycle = new ProviderLifecycle(provider);
    const result = await lifecycle.connect();
    const capabilities = await provider.getCapabilities();

    return Response.json({
      data: {
        apiVersion: "v1",
        projectId,
        provider: stored.provider,
        health: result,
        capabilities,
      },
    });
  } finally {
    await lifecycle?.close();
    await auth.context.database.$disconnect();
  }
}
