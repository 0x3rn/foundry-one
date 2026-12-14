import { resolveCorrelationId, withCorrelationHeaders } from "@foundry/observability";
import { validateRuntimeEnvironment } from "@/lib/env-validation";

export async function GET(request: Request): Promise<Response> {
  const correlationId = resolveCorrelationId(request.headers);
  const envReport = validateRuntimeEnvironment();

  return Response.json(
    {
      status: envReport.valid ? "ok" : "degraded",
      requestId: correlationId,
      configured: envReport.configured,
      missingCount: envReport.missing.length,
    },
    {
      status: envReport.valid ? 200 : 503,
      headers: withCorrelationHeaders(correlationId),
    },
  );
}
