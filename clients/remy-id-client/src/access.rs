//! Checking access tokens in an app's API, locally, against Remy ID's JWKS (RFC 9068).
//!
//! An app that asks for its resource (`api://<app id>`, [`crate::Config::with_resource`]) gets
//! JWT access tokens: the API checks the signature and claims itself, with no call to Remy ID per
//! request. [`AccessTokenVerifier`] finds the JWKS through discovery, keeps it for
//! [`DEFAULT_JWKS_TTL`] (so a key Remy ID revoked stops being trusted within that time), fetches it
//! again when a token names a key it doesn't have (rotation; at most once per
//! [`UNKNOWN_KEY_COOLDOWN`], so made-up `kid`s can't make it hammer Remy ID), and keeps using the
//! last copy while Remy ID can't be reached.
//!
//! What local checking can't see: a token stays valid until it expires (Remy ID issues apps' for
//! 15 minutes), even after the person signs out, is disabled, or their refresh token is revoked.
//! Remy ID's identity notices tell the app at once; introspection (by the app's web client) gives
//! a live answer where one is worth a request.

use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Deserialize;
use tokio::sync::{Mutex, OnceCell, RwLock};
use url::Url;

use crate::config::check_secure;
use crate::error::{Error, Result};
use crate::jwt::{self, AccessExpectations, AccessTokenClaims, Jwks};

/// How long a fetched JWKS is used before it is fetched again.
pub const DEFAULT_JWKS_TTL: Duration = Duration::from_secs(5 * 60);
/// The least time between two fetches caused by an unknown `kid`, or after a failed fetch.
pub const UNKNOWN_KEY_COOLDOWN: Duration = Duration::from_secs(30);
/// Maximum age of a cached JWKS that may still be served when refreshes keep failing.
pub const MAX_STALE_JWKS: Duration = Duration::from_secs(24 * 3600);

#[derive(Debug, Deserialize)]
struct IssuerMetadata {
    issuer: String,
    jwks_uri: Url,
}

struct KeySet {
    jwks: Arc<Jwks>,
    /// When this key set was last successfully fetched.
    loaded_at: Instant,
    /// When the last fetch (successful or failed) happened (for cooldown gating).
    fetched_at: Instant,
    /// When the next fetch is due: TTL after a good fetch, the cooldown after a failed one.
    refresh_at: Instant,
}

impl KeySet {
    fn is_due(&self, unknown_key: bool, cooldown: Duration, now: Instant) -> bool {
        if unknown_key {
            now.duration_since(self.fetched_at) >= cooldown
        } else {
            now >= self.refresh_at
        }
    }
}

/// Checks Remy ID access tokens for one app's API. Cheap to share (`Arc`); `verify` takes `&self`.
///
/// ```no_run
/// # async fn run(bearer: &str) -> remy_id_client::Result<()> {
/// use remy_id_client::AccessTokenVerifier;
///
/// let verifier = AccessTokenVerifier::new("https://remy-id.ubuntusoftware.net", "api://remy-sport")?;
/// let claims = verifier.verify(bearer).await?; // Error::AccessToken → 401
/// println!("{} via {}", claims.sub, claims.client_id);
/// # Ok(()) }
/// ```
pub struct AccessTokenVerifier {
    issuer: Url,
    audience: String,
    http: reqwest::Client,
    leeway: Duration,
    jwks_ttl: Duration,
    cooldown: Duration,
    metadata: OnceCell<Arc<IssuerMetadata>>,
    keys: RwLock<Option<KeySet>>,
    /// Held across a fetch, so concurrent requests share one.
    fetching: Mutex<()>,
}

impl AccessTokenVerifier {
    /// A verifier for tokens Remy ID at `issuer` (its issuer, or just its origin) issued for
    /// `audience`, the app's resource (`api://<app id>`), with its own HTTP stack.
    pub fn new(issuer: &str, audience: &str) -> Result<Self> {
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .user_agent(concat!("remy-id-client/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|e| Error::Config(format!("HTTP client: {e}")))?;
        Self::with_http_client(issuer, audience, http)
    }

    /// The same, on the app's own `reqwest::Client`.
    pub fn with_http_client(issuer: &str, audience: &str, http: reqwest::Client) -> Result<Self> {
        let issuer = Url::parse(issuer.trim())
            .map_err(|e| Error::Config(format!("issuer {issuer:?} is not a URL: {e}")))?;
        if issuer.query().is_some() || issuer.fragment().is_some() {
            return Err(Error::Config(
                "issuer must not contain a query or fragment".into(),
            ));
        }
        check_secure(&issuer, "issuer")?;
        let audience = audience.trim().to_string();
        crate::config::check_resource(&audience)?;
        Ok(Self {
            issuer,
            audience,
            http,
            leeway: Duration::from_secs(60),
            jwks_ttl: DEFAULT_JWKS_TTL,
            cooldown: UNKNOWN_KEY_COOLDOWN,
            metadata: OnceCell::new(),
            keys: RwLock::new(None),
            fetching: Mutex::new(()),
        })
    }

    /// Clock skew allowed on `exp`, `iat` and `nbf` (default 60 seconds).
    pub fn with_leeway(mut self, leeway: Duration) -> Self {
        self.leeway = leeway;
        self
    }

    /// How long a fetched JWKS is trusted (default [`DEFAULT_JWKS_TTL`]): the longest a key Remy
    /// ID revoked is still accepted here.
    pub fn with_jwks_ttl(mut self, ttl: Duration) -> Self {
        self.jwks_ttl = ttl;
        self
    }

    /// The least time between two fetches an unknown `kid` (or a failed fetch) causes (default
    /// [`UNKNOWN_KEY_COOLDOWN`]).
    pub fn with_refetch_cooldown(mut self, cooldown: Duration) -> Self {
        self.cooldown = cooldown;
        self
    }

    /// The audience every token must carry.
    pub fn audience(&self) -> &str {
        &self.audience
    }

    /// Checks `token` (the bearer value, without `Bearer `) and returns its claims.
    /// [`Error::AccessToken`]: refuse the request (401). [`Error::Network`] or
    /// [`Error::Discovery`]: the JWKS could not be had at all (503).
    pub async fn verify(&self, token: &str) -> Result<AccessTokenClaims> {
        let metadata = self.metadata().await?;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or_default();
        let expect = AccessExpectations {
            issuer: &metadata.issuer,
            audience: &self.audience,
            now,
            leeway: self.leeway.as_secs() as i64,
        };
        let jwks = self.jwks(false).await?;
        match jwt::verify_access_token(token, &jwks, &expect) {
            // A key Remy ID added since the JWKS was fetched: fetch it again (rate-limited), once.
            Err(e) if e.is_unknown_key() => {
                let again = self.jwks(true).await?;
                jwt::verify_access_token(token, &again, &expect).map_err(Error::AccessToken)
            }
            other => other.map_err(Error::AccessToken),
        }
    }

    /// Discovery's `issuer` and `jwks_uri`, fetched once and checked. A failure is not kept.
    async fn metadata(&self) -> Result<Arc<IssuerMetadata>> {
        self.metadata
            .get_or_try_init(|| async {
                let base = self.issuer.as_str().trim_end_matches('/');
                let url = Url::parse(&format!("{base}/.well-known/openid-configuration"))
                    .map_err(|e| Error::Config(format!("discovery URL: {e}")))?;
                let res = self.http.get(url.clone()).send().await?;
                if !res.status().is_success() {
                    return Err(Error::Discovery(format!("{url}: HTTP {}", res.status())));
                }
                let doc: IssuerMetadata = res
                    .json()
                    .await
                    .map_err(|e| Error::Discovery(format!("{url}: {e}")))?;
                let named = doc.issuer.trim_end_matches('/');
                let origin_only = self.issuer.path() == "/" || self.issuer.path().is_empty();
                let issuer_ok = if origin_only {
                    Url::parse(named).is_ok_and(|u| u.origin() == self.issuer.origin())
                } else {
                    named == base
                };
                if !issuer_ok {
                    return Err(Error::Discovery(format!(
                        "the document at {base} names issuer {}; configure that issuer",
                        doc.issuer
                    )));
                }
                check_secure(&doc.jwks_uri, "jwks_uri")
                    .map_err(|e| Error::Discovery(e.to_string()))?;
                Ok(Arc::new(doc))
            })
            .await
            .cloned()
    }

    /// The key set: the kept one while it is fresh, else fetched (one fetch at a time).
    /// `unknown_key`: a token named a key the kept set lacks, so fetch now unless the last fetch
    /// was under the cooldown ago. A failed fetch keeps the last set, if any, for the cooldown.
    async fn jwks(&self, unknown_key: bool) -> Result<Arc<Jwks>> {
        if let Some(jwks) = self.kept(unknown_key).await {
            return Ok(jwks);
        }
        let _fetching = self.fetching.lock().await;
        // Another request may have fetched it while this one waited.
        if let Some(jwks) = self.kept(unknown_key).await {
            return Ok(jwks);
        }
        let fetched = self.fetch_jwks().await;
        let now = Instant::now();
        let mut keys = self.keys.write().await;
        match (fetched, keys.as_mut()) {
            (Ok(jwks), _) => {
                let jwks = Arc::new(jwks);
                *keys = Some(KeySet {
                    jwks: jwks.clone(),
                    loaded_at: now,
                    fetched_at: now,
                    refresh_at: now + self.jwks_ttl,
                });
                Ok(jwks)
            }
            (Err(e), Some(kept)) if now.duration_since(kept.loaded_at) < MAX_STALE_JWKS => {
                log::warn!("remy-id: JWKS fetch failed, using the last one: {e}");
                kept.fetched_at = now;
                kept.refresh_at = now + self.cooldown;
                Ok(kept.jwks.clone())
            }
            (Err(e), _) => {
                *keys = None;
                Err(e)
            }
        }
    }

    /// The kept key set, unless a fetch is due.
    async fn kept(&self, unknown_key: bool) -> Option<Arc<Jwks>> {
        let keys = self.keys.read().await;
        keys.as_ref()
            .filter(|kept| !kept.is_due(unknown_key, self.cooldown, Instant::now()))
            .map(|kept| kept.jwks.clone())
    }

    async fn fetch_jwks(&self) -> Result<Jwks> {
        let metadata = self.metadata().await?;
        let res = self.http.get(metadata.jwks_uri.clone()).send().await?;
        if !res.status().is_success() {
            return Err(Error::Discovery(format!("jwks: HTTP {}", res.status())));
        }
        res.json()
            .await
            .map_err(|e| Error::Discovery(format!("jwks: {e}")))
    }
}

impl std::fmt::Debug for AccessTokenVerifier {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AccessTokenVerifier")
            .field("issuer", &self.issuer.as_str())
            .field("audience", &self.audience)
            .finish_non_exhaustive()
    }
}
