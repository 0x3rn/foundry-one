import { PrismaProviderConnectionStore, PrismaSecurityFindingStore } from "@foundry/database";
import { createKeyringFromEnvironment, CredentialVault } from "@foundry/encryption";
import { ProviderLifecycle } from "@foundry/providers-core";
import { computeSecurityScore } from "@foundry/security";
import { createProviderFromConnection } from "@/lib/provider-factory";
import { authenticatePublicApiRequest, publicApiError } from "@/lib/public-api-auth";

export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  const { projectId } = await context.params;
  const auth = await authenticatePublicApiRequest({
    request,
    requiredScope: "security:read",
    projectId,
    action: "public_api.security.read",
    resourceType: "security",
  });
  if ("error" in auth) return auth.error;

  try {
    const store = new PrismaSecurityFindingStore(auth.context.database);
    const [findings, history] = await Promise.all([
      store.listByProject(projectId),
      store.getScoreHistory(projectId, 12),
    ]);
    const score = computeSecurityScore(findings);
    return Response.json({
      data: { apiVersion: "v1", projectId, score, findings, history },
    });
  } finally {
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
    requiredScope: "security:scan",
    projectId,
    action: "public_api.security.scan",
    resourceType: "security",
  });
  if ("error" in auth) return auth.error;

  let lifecycle: ProviderLifecycle | undefined;
  try {
    const { database } = auth.context;
    const conn = await database.providerConnection.findFirst({
      where: { projectId },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
    if (!conn) {
      return publicApiError(
        "CONNECTION_NOT_FOUND",
        "No provider connection found for security scan.",
        404,
      );
    }
    const connStore = new PrismaProviderConnectionStore(database);
    const stored = await connStore.findById(conn.id);
    if (!stored) {
      return publicApiError("CONNECTION_NOT_FOUND", "Provider connection unavailable.", 404);
    }

    const vault = new CredentialVault(createKeyringFromEnvironment());
    const provider = await createProviderFromConnection({
      provider: stored.provider,
      credentials: vault.decrypt(stored.credential),
    });
    lifecycle = new ProviderLifecycle(provider);
    await lifecycle.connect();
    const service = provider.services.security;
    if (!service?.runSecurityScan) {
      return publicApiError(
        "UNSUPPORTED_CAPABILITY",
        "Security scanning is unsupported on this provider.",
        422,
      );
    }

    const report = await service.runSecurityScan();
    const findingStore = new PrismaSecurityFindingStore(database);
    const synced = await findingStore.syncScanFindings(
      projectId,
      report.findings,
      report.degradedDomains,
      `${stored.provider}.security`,
      new Date(report.scannedAt),
    );
    return Response.json({
      data: {
        apiVersion: "v1",
        projectId,
        scannedAt: report.scannedAt,
        score: synced.score,
        delta: synced.delta,
        findings: synced.findings,
      },
    });
  } finally {
    await lifecycle?.close();
    await auth.context.database.$disconnect();
  }
}
