# Signing algorithms: EdDSA, and what RS256 or ES256 would take

For the people who build Remy ID (plans/product.md stage 7, "look into RS256"). Checked on 2026-12-25 against the
sources linked below. Remy ID's signing is unchanged: EdDSA (Ed25519) only. The public side of this note is the
"Signing algorithm" section of `/docs/add-sign-in` (`src/pages/docs/add-sign-in.md`).

## Do .NET and Spring Security accept EdDSA ID tokens today?

**.NET (Microsoft.IdentityModel): no, in no released version.**

- The latest release, 8.25.0 (2026-12-02), and `dev` at 5441bd5 (2026-12-18) define no EdDSA algorithm and no `OKP`
  key type: the key types are EC, RSA, oct and AKP (ML-DSA)
  ([JsonWebAlgorithmsKeyTypes.cs](https://github.com/AzureAD/azure-activedirectory-identitymodel-extensions-for-dotnet/blob/5441bd5b2272182129a4c8cce0faf8771ae5ac3f/src/Microsoft.IdentityModel.Tokens/JsonWebAlgorithmsKeyTypes.cs#L13-L18)).
- An Ed25519 key in our signing keys is skipped quietly, not refused: `JsonWebKeySet.GetSigningKeys()` logs IDX10810
  and drops it, because `SkipUnresolvedJsonWebKeys` defaults to true
  ([JsonWebKeySet.cs](https://github.com/AzureAD/azure-activedirectory-identitymodel-extensions-for-dotnet/blob/5441bd5b2272182129a4c8cce0faf8771ae5ac3f/src/Microsoft.IdentityModel.Tokens/JsonWebKeySet.cs#L183-L191)).
  The app then fails at token validation with IDX10511, which is confusing to debug.
- Tracking: issue [#2426](https://github.com/AzureAD/azure-activedirectory-identitymodel-extensions-for-dotnet/issues/2426)
  is open since 2023-12; community PR
  [#2427](https://github.com/AzureAD/azure-activedirectory-identitymodel-extensions-for-dotnet/pull/2427) has had no
  activity since 2024-06. The runtime has no Ed25519 type either: API issue
  [dotnet/runtime#63174](https://github.com/dotnet/runtime/issues/63174#issuecomment-7500244002) is approved but in
  milestone "Future", and a .NET crypto owner wrote on 2026-12-08 that it may be "effectively dead".
- Workaround: [ScottBrady.IdentityModel 4.1.0](https://www.nuget.org/packages/ScottBrady.IdentityModel/4.1.0)
  (BouncyCastle) gives an `EdDsaSecurityKey`; the app still converts our keys itself
  ([a worked example](https://damienbod.com/2025/08/06/use-eddsa-signatures-to-validate-tokens-in-asp-net-core-using-openid-connect/)).

**Spring Security: no.** Release 7.2.1 (2026-12-18), `main` at c09e55a (2026-12-22):

- `SignatureAlgorithm` has only RS*, ES* and PS*
  ([SignatureAlgorithm.java](https://github.com/spring-projects/spring-security/blob/c09e55a6924e876aafd0c8802a9503da303f0fcb/oauth2/oauth2-jose/src/main/java/org/springframework/security/oauth2/jose/jws/SignatureAlgorithm.java#L31-L71)).
- `NimbusJwtDecoder.withJwkSetUri` defaults to RS256 and takes only that enum
  ([NimbusJwtDecoder.java](https://github.com/spring-projects/spring-security/blob/c09e55a6924e876aafd0c8802a9503da303f0fcb/oauth2/oauth2-jose/src/main/java/org/springframework/security/oauth2/jwt/NimbusJwtDecoder.java#L285-L286));
  `withIssuerLocation` looks only at RSA and EC keys and fails on ours with "Failed to find any algorithms from the
  JWK set"
  ([JwtDecoderProviderConfigurationUtils.java](https://github.com/spring-projects/spring-security/blob/c09e55a6924e876aafd0c8802a9503da303f0fcb/oauth2/oauth2-jose/src/main/java/org/springframework/security/oauth2/jwt/JwtDecoderProviderConfigurationUtils.java#L121-L148)).
- `OidcIdTokenDecoderFactory` (Spring's OIDC login) defaults to RS256 and fails anything else with
  `missing_signature_verifier`
  ([OidcIdTokenDecoderFactory.java](https://github.com/spring-projects/spring-security/blob/c09e55a6924e876aafd0c8802a9503da303f0fcb/oauth2/oauth2-client/src/main/java/org/springframework/security/oauth2/client/oidc/authentication/OidcIdTokenDecoderFactory.java#L134-L191)).
- Underneath, Nimbus 10.x verifies MAC, RSA and EC only; EdDSA verification arrives in the unreleased Nimbus 11.0
  ([DefaultJWSVerifierFactory, 10.11.1](https://bitbucket.org/connect2id/nimbus-jose-jwt/raw/10.11.1/src/main/java/com/nimbusds/jose/crypto/factories/DefaultJWSVerifierFactory.java),
  [CHANGELOG](https://bitbucket.org/connect2id/nimbus-jose-jwt/raw/master/CHANGELOG.txt)).
- Tracking: [#8960](https://github.com/spring-projects/spring-security/issues/8960) closed in 2020;
  [#17098](https://github.com/spring-projects/spring-security/issues/17098) is open (the encoder; comments ask for the
  decoder); draft PR [#19175](https://github.com/spring-projects/spring-security/pull/19175) covers the encoder only.
  The workaround is a custom `JwtDecoder` / `JwtDecoderFactory<ClientRegistration>` around Nimbus's Tink-based
  `Ed25519Verifier`.

So a .NET or Spring app can use Remy ID today only with extra code, and both fail in ways that don't point at the
algorithm. OpenID Connect Core also makes RS256 the one algorithm every provider must offer for ID tokens, and
Better Auth issue [#13434](https://github.com/better-auth/better-auth/issues/13434) notes our default advertises only
EdDSA.

## What adding RS256 or ES256 beside EdDSA would take

Better Auth 1.7 (we run 1.7.31; read at tag v1.7.32):

- **Algorithms it can sign with:** EdDSA (Ed25519, the default), ES256, ES512, PS256 and RS256
  ([jwt/types.ts](https://github.com/better-auth/better-auth/blob/5ee18a9c2e01f481a444436ad7d6eee6181df87a/packages/better-auth/src/plugins/jwt/types.ts#L25-L60)).
- **Several keys at once: yes.** `jwks.keyPairConfigs` declares extra algorithms; each extra key is made on the first
  signature that asks for it ([jwt/sign.ts](https://github.com/better-auth/better-auth/blob/5ee18a9c2e01f481a444436ad7d6eee6181df87a/packages/better-auth/src/plugins/jwt/sign.ts#L137-L210)).
  The keys endpoint publishes every unexpired key of any algorithm
  ([jwt/index.ts](https://github.com/better-auth/better-auth/blob/5ee18a9c2e01f481a444436ad7d6eee6181df87a/packages/better-auth/src/plugins/jwt/index.ts#L205-L238)),
  and discovery lists the primary algorithm plus the extras
  ([oauth-provider/metadata.ts](https://github.com/better-auth/better-auth/blob/5ee18a9c2e01f481a444436ad7d6eee6181df87a/packages/oauth-provider/src/metadata.ts#L199-L208)).
- **But ID tokens on 1.7 always use the primary algorithm** (`keyPairConfig.alg`): the token code never asks for
  another, and `id_token_signed_response_alg` is not read
  ([oauth-provider/token.ts](https://github.com/better-auth/better-auth/blob/5ee18a9c2e01f481a444436ad7d6eee6181df87a/packages/oauth-provider/src/token.ts#L266-L276)).
  JWT access tokens can be pinned to an algorithm per resource (same file, L363-L375).
- **Per-client choice** arrives with PR [#13128](https://github.com/better-auth/better-auth/pull/13128), released only
  in v1.8.0-beta.13: it reads the client's `idTokenSignedResponseAlg` and signs with a key of that algorithm.
- **Switching the primary on 1.7 doesn't take** by itself: it keeps signing with the live key of the old algorithm
  ([jwt/sign.ts](https://github.com/better-auth/better-auth/blob/5ee18a9c2e01f481a444436ad7d6eee6181df87a/packages/better-auth/src/plugins/jwt/sign.ts#L137-L210));
  open PR [#13282](https://github.com/better-auth/better-auth/pull/13282) fixes that.

So, on our side:

1. **Wait for Better Auth 1.8** (per-client `id_token_signed_response_alg`), then add RS256 (or ES256) to
   `keyPairConfigs` beside EdDSA, keep EdDSA primary, and let a client registration choose RS256. Existing apps see
   no change; a .NET or Spring app is registered with RS256.
2. **Our key schedule must learn a second algorithm**: `src/lib/jwt-keyring.ts` and `src/crons/signing-keys.ts`
   pre-publish, rotate, retire and revoke one key at a time today. Each algorithm needs its own pre-published next
   key, or the first RS256 signature makes a key apps haven't cached.
3. **The surfaces**: a field on client registration (contract, `/admin/clients`, the CLI, `POST /api/clients` as an
   optional field), discovery's `id_token_signing_alg_values_supported` (and the tests that pin it to `["EdDSA"]`),
   the docs' signing section, the notice signer (stays EdDSA), and `clients/` (its verifier accepts EdDSA only and
   would keep doing so for our own apps).
4. **Not recommended on 1.7**: making RS256 primary for everyone changes every app's tokens, and the switch itself
   needs the #13282 fix.

Until then the public docs say plainly that .NET and Spring need extra code, and point at the workarounds.
