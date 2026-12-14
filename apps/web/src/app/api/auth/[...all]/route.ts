import { toNextJsHandler } from "better-auth/next-js";
import { AuthConfigurationError } from "@foundry/auth";
import { createRequestAuth, getFoundryCloudflareContext } from "@/lib/cloudflare-runtime";

function createHandler(method: "GET" | "POST") {
  return async (request: Request) => {
    const cf = await getFoundryCloudflareContext();
    const { auth, dispose } = createRequestAuth(cf.env);

    try {
      const handlers = toNextJsHandler(auth);
      return await (method === "GET" ? handlers.GET(request) : handlers.POST(request));
    } catch (error) {
      if (error instanceof AuthConfigurationError) {
        return Response.json(
          {
            error: {
              code: error.code,
              message: error.message,
            },
          },
          { status: 503 },
        );
      }

      throw error;
    } finally {
      if (cf.ctx) {
        cf.ctx.waitUntil(dispose());
      } else {
        await dispose();
      }
    }
  };
}

export const GET = createHandler("GET");
export const POST = createHandler("POST");
