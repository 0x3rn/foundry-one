import { resolveCorrelationId, withCorrelationHeaders } from "@foundry/observability";
import { getFoundryCloudflareContext } from "@/lib/cloudflare-runtime";
import { validateRuntimeEnvironment } from "@/lib/env-validation";

export async function GET(request: Request): Promise<Response> {
  const correlationId = resolveCorrelationId(request.headers);
  const { env } = await getFoundryCloudflareContext();
  const envReport = validateRuntimeEnvironment(process.env, env);

  return Response.json(
    {
      status: envReport.valid ? "ok" : "degraded",
      requestId: correlationId,
      configured: envReport.configured,
      cloudflare: envReport.cloudflare,
      missingCount: envReport.missing.length,
    },
    {
      status: envReport.valid ? 200 : 503,
      headers: withCorrelationHeaders(correlationId),
    },
  );
}
