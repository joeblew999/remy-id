// Discovery says only what registration can do (src/lib/discovery-spec.ts). @better-auth/oauth-provider
// serves /api/auth/.well-known/openid-configuration and …/oauth-authorization-server from its own
// `onRequest`, which answers before any endpoint hook runs, so this plugin, listed just before the
// provider in src/auth.ts, asks the provider for the document and trims it. The root
// /.well-known/* routes (src/routes/.well-known/) fetch the same paths in-process, so all the
// discovery addresses serve the same document.
import type { BetterAuthPlugin } from "better-auth";
import { DiscoveryDocumentSchema, honestMetadata } from "./discovery-spec";

const DISCOVERY_PATH =
  /\/\.well-known\/(?:openid-configuration|oauth-authorization-server)(?:\/|$)/;

/** The provider's answer, trimmed when it is a JSON document; anything else (405, HEAD) as it was. */
async function trimmed(response: Response): Promise<Response> {
  const type = response.headers.get("content-type") ?? "";
  if (response.status !== 200 || !type.includes("application/json")) {
    return response;
  }
  const doc = DiscoveryDocumentSchema.safeParse(await response.clone().json());
  if (!doc.success) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new Response(JSON.stringify(honestMetadata(doc.data)), { status: 200, headers });
}

export function honestDiscovery(provider: Pick<BetterAuthPlugin, "onRequest">): BetterAuthPlugin {
  return {
    id: "remy-honest-discovery",
    onRequest: async (request, ctx) => {
      if (!provider.onRequest || !DISCOVERY_PATH.test(new URL(request.url).pathname)) {
        return undefined;
      }
      const answered = await provider.onRequest(request, ctx);
      if (!answered || !("response" in answered)) {
        return answered;
      }
      return { response: await trimmed(answered.response) };
    },
  };
}
