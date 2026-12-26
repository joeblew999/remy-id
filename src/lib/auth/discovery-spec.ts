// What discovery may say (plans/product.md stage 7): only what an app can actually be registered
// for. Plain data and one pure function, shared by the Better Auth plugin that serves discovery
// (src/lib/discovery-plugin.ts) and the tests (tests/discovery.test.ts).
//
// Remy ID registers web and service clients with `client_secret_basic` and native clients with
// `none` (src/lib/clients.ts), and nothing else: no `client_secret_post` (refused with
// invalid_client), no `private_key_jwt` (registration takes no `jwks` or `jwks_uri`), and no
// back-channel logout (registration takes no `backchannel_logout_uri`; notices to the app's events
// URL do that job, src/lib/security-events.ts). @better-auth/oauth-provider advertises all of them
// whenever its jwt plugin is on, so the document it builds is trimmed to this before it is served.
import { z } from "zod";

/** A discovery document: a JSON object. */
export const DiscoveryDocumentSchema = z.record(z.string(), z.json());
export type DiscoveryDocument = z.infer<typeof DiscoveryDocumentSchema>;

/** How an app authenticates at the token endpoint: native apps send none, the rest HTTP Basic. */
export const TOKEN_ENDPOINT_AUTH_METHODS = ["none", "client_secret_basic"] as const;

/** At introspection only confidential clients authenticate, with HTTP Basic. */
export const INTROSPECTION_AUTH_METHODS = ["client_secret_basic"] as const;

/** Fields only `private_key_jwt` / `client_secret_jwt` give meaning to: left out. */
export const JWT_AUTH_ALG_FIELDS = [
  "token_endpoint_auth_signing_alg_values_supported",
  "introspection_endpoint_auth_signing_alg_values_supported",
  "revocation_endpoint_auth_signing_alg_values_supported",
] as const;

function only(
  value: DiscoveryDocument[string] | undefined,
  allowed: ReadonlyArray<string>,
): Array<string> {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && allowed.includes(item))
    : [...allowed];
}

/**
 * The discovery document (OpenID Connect or RFC 8414) trimmed to what registration can do: the
 * auth methods it registers, no signing algorithms for JWT client authentication, and back-channel
 * logout off. Every other field is kept as it is.
 */
export function honestMetadata(doc: Readonly<DiscoveryDocument>): DiscoveryDocument {
  const out: DiscoveryDocument = { ...doc };
  for (const field of JWT_AUTH_ALG_FIELDS) {
    delete out[field];
  }
  out.token_endpoint_auth_methods_supported = only(
    doc.token_endpoint_auth_methods_supported,
    TOKEN_ENDPOINT_AUTH_METHODS,
  );
  if ("introspection_endpoint_auth_methods_supported" in doc) {
    out.introspection_endpoint_auth_methods_supported = only(
      doc.introspection_endpoint_auth_methods_supported,
      INTROSPECTION_AUTH_METHODS,
    );
  }
  if ("revocation_endpoint_auth_methods_supported" in doc) {
    out.revocation_endpoint_auth_methods_supported = only(
      doc.revocation_endpoint_auth_methods_supported,
      TOKEN_ENDPOINT_AUTH_METHODS,
    );
  }
  out.backchannel_logout_supported = false;
  out.backchannel_logout_session_supported = false;
  return out;
}
