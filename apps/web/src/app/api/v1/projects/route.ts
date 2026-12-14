import { authenticatePublicApiRequest } from "@/lib/public-api-auth";

export async function GET(request: Request): Promise<Response> {
  const auth = await authenticatePublicApiRequest({
    request,
    requiredScope: "projects:read",
    action: "public_api.projects.list",
    resourceType: "project",
  });
  if ("error" in auth) return auth.error;

  try {
    const { database, principal } = auth.context;
    const projects = await database.project.findMany({
      where: {
        workspaceId: principal.workspaceId,
        ...(principal.projectId ? { id: principal.projectId } : {}),
      },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        name: true,
        slug: true,
        environment: true,
        createdAt: true,
        providerConnections: {
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            name: true,
            provider: true,
            status: true,
            capabilities: true,
            lastCheckedAt: true,
          },
        },
      },
    });

    return Response.json({
      data: {
        apiVersion: "v1",
        workspaceId: principal.workspaceId,
        projects: projects.map((project) => ({
          ...project,
          createdAt: project.createdAt.toISOString(),
          providerConnections: project.providerConnections.map((conn) => ({
            ...conn,
            lastCheckedAt: conn.lastCheckedAt ? conn.lastCheckedAt.toISOString() : null,
          })),
        })),
      },
    });
  } finally {
    await auth.context.database.$disconnect();
  }
}
