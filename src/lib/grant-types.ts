// Token-exchange names shared by the server, the CLI and the app-side client (no database code, so
// cli/ and the contract can import it).

/**
 * RFC 8693 token exchange (src/lib/token-exchange.ts): on a native client only, and only when its
 * app was added through "add app" with a sign-in provider on (src/lib/app-registry.ts).
 */
export const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";

/**
 * Apple's subject: the native authorization code, which Remy ID redeems at Apple (that also gives
 * the refresh token account deletion revokes). A type is a name, not a URL to fetch. The same
 * strings as clients/remy-id-client/src/client.rs.
 */
export const APPLE_CODE_TOKEN_TYPE =
  "https://remy-id.ubuntusoftware.net/token-type/apple-authorization-code";
