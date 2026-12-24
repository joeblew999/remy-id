//! # remy-id-client
//!
//! The protocol core every Remy app uses to sign in through Remy ID (plans/apps-on-remy-id.md):
//! OpenID Connect for native apps (RFC 8252), no UI. The Tauri plugin
//! (`tauri-plugin-remy-id`) puts the system browser and deep links on top; anything else (a CLI,
//! another shell) can drive it directly:
//!
//! ```no_run
//! # async fn run() -> remy_id_client::Result<()> {
//! use std::sync::Arc;
//! use remy_id_client::{AuthorizeOptions, Client, Config, MemoryStore};
//!
//! let config = Config::new("https://remy-id.ubuntusoftware.net", "remy-id-example")?;
//! let client = Client::new(config, Arc::new(MemoryStore::new()))?;
//!
//! let request = client
//!     .authorization_request("net.ubuntusoftware.remyid.example:/oauth/callback", &AuthorizeOptions::default())
//!     .await?;
//! // open request.url() in the system browser; the OS hands the redirect back:
//! # let callback: url::Url = "net.ubuntusoftware.remyid.example:/oauth/callback?code=x&state=y".parse().unwrap();
//! let user = client.complete_authorization(&request, &callback).await?;
//! let token = client.access_token(false).await?; // refreshes (and rotates) when needed
//! client.sign_out().await?;                       // revokes, deletes the keychain item
//! # Ok(()) }
//! ```
//!
//! What it does, in order (plans/native-apps.md has the server side):
//!
//! 1. Discovery (`/.well-known/openid-configuration`), checked: issuer, https endpoints, PKCE S256,
//!    public clients.
//! 2. A fresh PKCE verifier (S256), `state` and `nonce` per sign-in; the authorization URL.
//! 3. The callback: `state` first (a callback this sign-in did not start is dropped before any
//!    exchange), `iss` (RFC 9207), `error`, then the code exchange as a public client: the
//!    verifier and `client_id`, never a secret.
//! 4. The id_token, verified against `/api/auth/jwks`: EdDSA signature, `iss`, `aud`/`azp`, `exp`,
//!    `iat`/`nbf`, `nonce`. Email and name come from userinfo, whose `sub` must match.
//! 5. The refresh token goes to the OS keychain ([`KeyringStore`]); the access token stays in
//!    memory. Refresh is single-flight and writes the rotated refresh token before the new
//!    access token is used; `invalid_grant` (expired, revoked, replayed) signs the person out.
//! 6. Sign-out revokes the refresh token and deletes the item. An opaque access token ends with
//!    it; a JWT one (below) stays valid at the app's API until it expires.
//!
//! With the app's resource configured ([`Config::with_resource`], `api://<app id>`), every
//! sign-in and refresh asks for it, and the access tokens are JWTs (RFC 9068) the app's own API
//! checks locally with [`AccessTokenVerifier`], with no call to Remy ID per request:
//!
//! ```no_run
//! # async fn api(bearer: &str) -> remy_id_client::Result<()> {
//! let verifier = remy_id_client::AccessTokenVerifier::new(
//!     "https://remy-id.ubuntusoftware.net",
//!     "api://remy-sport",
//! )?;
//! let claims = verifier.verify(bearer).await?; // Error::AccessToken → answer 401
//! # let _ = claims.sub; Ok(()) }
//! ```

mod access;
mod client;
mod config;
mod discovery;
mod error;
pub mod jwt;
mod pkce;
mod store;

pub use access::{AccessTokenVerifier, DEFAULT_JWKS_TTL, UNKNOWN_KEY_COOLDOWN};
pub use client::{
    APPLE_CODE_TOKEN_TYPE, AuthorizationRequest, AuthorizeOptions, Client, ID_TOKEN_TOKEN_TYPE,
    Provider, ProviderCredential, ProviderNonce, SignOutOutcome, TOKEN_EXCHANGE_GRANT, User,
    same_endpoint,
};
pub use config::{
    Config, DEFAULT_SCOPES, RedirectKind, scheme_redirect_uri, validate_redirect_uri,
};
pub use discovery::Discovery;
pub use error::{Error, Result};
pub use jwt::{AccessTokenClaims, TokenError};
pub use pkce::{Pkce, random_urlsafe, s256_challenge};
#[cfg(all(feature = "keyring", not(target_os = "android")))]
pub use store::KeyringStore;
pub use store::{MemoryStore, StoreError, TokenStore};
pub use url::Url;
