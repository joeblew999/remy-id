//! The client: sign in (authorization code + PKCE as a public client), keep the session (access
//! token in memory, refresh token in the keychain), refresh with rotation, sign out (revoke).

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex, OnceCell, RwLock};
use url::Url;

use crate::config::{Config, validate_redirect_uri};
use crate::discovery::{Discovery, discovery_url};
use crate::error::{Error, Result};
use crate::jwt::{self, Expectations, IdTokenClaims, Jwks};
use crate::pkce::{Pkce, random_urlsafe};
use crate::store::TokenStore;

/// Options for one authorization request.
#[derive(Debug, Clone, Default)]
pub struct AuthorizeOptions {
    /// OIDC `prompt`, e.g. `"login"` to ask for a fresh sign-in even with a browser session.
    pub prompt: Option<String>,
    /// OIDC `login_hint`: the email address to prefill on Remy ID's sign-in page.
    pub login_hint: Option<String>,
    /// `idp_hint`: which sign-in method Remy ID's page should go straight to (`apple`,
    /// `google`). Remy ID shows its usual choice when it does not honour the hint.
    pub idp_hint: Option<Provider>,
}

/// A started sign-in: the URL to show the person, and the secrets to finish it with. Keep it until
/// the callback arrives; it is single use.
pub struct AuthorizationRequest {
    url: Url,
    redirect_uri: String,
    state: String,
    nonce: String,
    code_verifier: String,
}

impl AuthorizationRequest {
    /// The authorization URL to open in the system browser (or sign-in sheet).
    pub fn url(&self) -> &Url {
        &self.url
    }

    /// The redirect URI this request was made for (with the loopback port, if any).
    pub fn redirect_uri(&self) -> &str {
        &self.redirect_uri
    }

    /// The `state` sent. Callbacks with another state are not for this request.
    pub fn state(&self) -> &str {
        &self.state
    }

    /// True when `callback` is addressed to this request's redirect URI (same scheme, host, port
    /// and path), whatever its query. Use it to route deep links; the state is checked later.
    pub fn is_callback(&self, callback: &Url) -> bool {
        Url::parse(&self.redirect_uri).is_ok_and(|expected| same_endpoint(&expected, callback))
    }
}

impl std::fmt::Debug for AuthorizationRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AuthorizationRequest")
            .field("redirect_uri", &self.redirect_uri)
            .field("secrets", &"<redacted>")
            .finish()
    }
}

/// Two URLs name the same endpoint: scheme, host, port and path.
pub fn same_endpoint(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
        && a.path() == b.path()
}

/// The signed-in person, as the app sees them. Link your own records by `sub`, never by email.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct User {
    /// Remy ID's stable id for the person, the same in every Remy app.
    pub sub: String,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub email_verified: Option<bool>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub picture: Option<String>,
    #[serde(default)]
    pub locale: Option<String>,
    /// This sign-in created the Remy ID: Remy ID had not seen this person (with this sign-in
    /// method) before. Set only on the user a native sign-in returns, from the token-exchange
    /// grant's `remy_identity_created`; false everywhere else. An app may then offer "Used Remy
    /// before with another sign-in? Connect it" (Remy ID's /account#methods).
    #[serde(default)]
    pub is_new: bool,
}

/// What signing out did.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignOutOutcome {
    /// Remy ID confirmed the refresh token is revoked (which also ends its access tokens). False
    /// when there was nothing to revoke or Remy ID could not be reached; the local session is
    /// gone either way.
    pub revoked: bool,
}

/// A sign-in method Remy ID offers besides the email code. On the page it is a button; the plugin
/// signs in natively where that is required (Sign in with Apple on iPhone) and otherwise opens
/// Remy ID's own page for it (`idp_hint`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Apple,
    Google,
}

impl Provider {
    /// The name Remy ID uses (`apple`, `google`).
    pub fn as_str(self) -> &'static str {
        match self {
            Provider::Apple => "apple",
            Provider::Google => "google",
        }
    }
}

/// The token-exchange grant (RFC 8693) Remy ID uses to trade a native provider credential for its
/// own tokens (plans/mobile-sign-in.md, "The token-exchange grant").
pub const TOKEN_EXCHANGE_GRANT: &str = "urn:ietf:params:oauth:grant-type:token-exchange";
/// `subject_token_type` for a native Sign in with Apple authorization code (a name, not a URL).
pub const APPLE_CODE_TOKEN_TYPE: &str =
    "https://remy-id.ubuntusoftware.net/token-type/apple-authorization-code";
/// `subject_token_type` for a provider ID token (Google).
pub const ID_TOKEN_TOKEN_TYPE: &str = "urn:ietf:params:oauth:token-type:id_token";

/// What a native provider sign-in returned, to be traded for Remy ID tokens.
#[derive(Clone)]
pub enum ProviderCredential {
    /// Native Sign in with Apple: the one-time authorization code (Remy ID redeems it at Apple,
    /// which also gives Remy ID the refresh token it needs to revoke on account deletion), and the
    /// name Apple gives only the first time a person signs in to the app.
    Apple {
        authorization_code: String,
        name: Option<String>,
    },
    /// A Google ID token (Android Credential Manager). Not built in the plugin: Google signs in
    /// through Remy ID's page everywhere for now. Kept so adding it later is additive.
    Google { id_token: String },
}

impl ProviderCredential {
    pub fn provider(&self) -> Provider {
        match self {
            ProviderCredential::Apple { .. } => Provider::Apple,
            ProviderCredential::Google { .. } => Provider::Google,
        }
    }
}

impl std::fmt::Debug for ProviderCredential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProviderCredential")
            .field("provider", &self.provider())
            .field("credential", &"<redacted>")
            .finish()
    }
}

/// The nonce of one native sign-in. The provider gets [`ProviderNonce::hash`] (hex SHA-256,
/// which it puts in its identity token); Remy ID gets the raw value with the token exchange and
/// checks the two match. The raw value is never shown to the provider or the page.
pub struct ProviderNonce(String);

impl ProviderNonce {
    /// 32 random bytes, base64url.
    pub fn generate() -> Result<Self> {
        Ok(Self(random_urlsafe(32)?))
    }

    /// `hex(SHA-256(raw))`, what the provider's sign-in request carries.
    pub fn hash(&self) -> String {
        Sha256::digest(self.0.as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    pub(crate) fn raw(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for ProviderNonce {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ProviderNonce(<redacted>)")
    }
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    token_type: String,
    #[serde(default)]
    expires_in: Option<u64>,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    id_token: Option<String>,
    /// The token-exchange grant's sign-in created the Remy ID.
    #[serde(default)]
    remy_identity_created: Option<bool>,
}

#[derive(Deserialize)]
struct ErrorResponse {
    error: String,
    #[serde(default)]
    error_description: Option<String>,
}

#[derive(Deserialize)]
struct UserInfo {
    sub: String,
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    email_verified: Option<bool>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    picture: Option<String>,
    #[serde(default)]
    locale: Option<String>,
}

/// What goes into the keychain: the refresh token and whom it belongs to. A token stored for
/// another issuer or client id (a staging build, a renamed client) is never sent anywhere.
#[derive(Clone, Serialize, Deserialize)]
struct StoredSession {
    v: u8,
    issuer: String,
    client_id: String,
    sub: String,
    refresh_token: String,
}

struct AccessToken {
    token: String,
    expires_at: Instant,
}

#[derive(Default)]
struct SessionState {
    /// The store has been read this run.
    loaded: bool,
    stored: Option<StoredSession>,
    access: Option<AccessToken>,
    user: Option<User>,
}

/// How long the client caches the JWKS before refetching on the next id_token check.
const CLIENT_JWKS_TTL: Duration = Duration::from_secs(5 * 60);

/// One app's Remy ID client. Cheap to share (`Arc`); every method takes `&self`.
///
/// Needs a Tokio runtime (Tauri's is one): keychain calls run on its blocking pool.
pub struct Client {
    config: Config,
    http: reqwest::Client,
    store: Arc<dyn TokenStore>,
    discovery: OnceCell<Arc<Discovery>>,
    jwks: RwLock<Option<(Arc<Jwks>, Instant)>>,
    /// Held across a refresh, so only one refresh is ever in flight: two racing refreshes would
    /// replay the rotated token, and Remy ID then revokes the whole family.
    session: Mutex<SessionState>,
}

impl Client {
    /// A client with its own HTTP stack (rustls with the ring provider).
    pub fn new(config: Config, store: Arc<dyn TokenStore>) -> Result<Self> {
        // reqwest is built with `rustls-no-provider`: install ring unless the app installed a
        // provider already. ring, as Tauri's own `rustls-tls` feature, because it cross-compiles
        // to iOS and Android without cmake; rustls 0.23.48 deprecated it for lacking post-quantum
        // key exchange (aws-lc-rs has it). An app that wants that installs aws-lc-rs first.
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
        let http = reqwest::Client::builder()
            .timeout(config.http_timeout)
            .redirect(reqwest::redirect::Policy::none())
            .user_agent(concat!("remy-id-client/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|e| Error::Config(format!("HTTP client: {e}")))?;
        Self::with_http_client(config, store, http)
    }

    /// A client on the app's own `reqwest::Client` (its TLS roots, proxy, or platform verifier).
    /// Give it no redirect following: token requests must not be redirected.
    pub fn with_http_client(
        config: Config,
        store: Arc<dyn TokenStore>,
        http: reqwest::Client,
    ) -> Result<Self> {
        config.validate()?;
        Ok(Self {
            config,
            http,
            store,
            discovery: OnceCell::new(),
            jwks: RwLock::new(None),
            session: Mutex::new(SessionState::default()),
        })
    }

    pub fn config(&self) -> &Config {
        &self.config
    }

    /// The discovery document, fetched once and checked (issuer, https endpoints, S256, public
    /// clients). A failed fetch is not cached.
    pub async fn discovery(&self) -> Result<Arc<Discovery>> {
        self.discovery
            .get_or_try_init(|| async {
                let url = discovery_url(&self.config)?;
                let res = self.http.get(url.clone()).send().await?;
                if !res.status().is_success() {
                    return Err(Error::Discovery(format!("{url}: HTTP {}", res.status())));
                }
                let doc: Discovery = res
                    .json()
                    .await
                    .map_err(|e| Error::Discovery(format!("{url}: {e}")))?;
                doc.check(&self.config)?;
                Ok(Arc::new(doc))
            })
            .await
            .cloned()
    }

    /// Starts a sign-in for `redirect_uri`: a fresh PKCE verifier, `state` and `nonce`, and the
    /// authorization URL to open.
    pub async fn authorization_request(
        &self,
        redirect_uri: &str,
        options: &AuthorizeOptions,
    ) -> Result<AuthorizationRequest> {
        validate_redirect_uri(redirect_uri)?;
        let discovery = self.discovery().await?;
        let pkce = Pkce::generate()?;
        let state = random_urlsafe(16)?;
        let nonce = random_urlsafe(16)?;
        let mut url = discovery.authorization_endpoint.clone();
        {
            let mut query = url.query_pairs_mut();
            query
                .append_pair("response_type", "code")
                .append_pair("client_id", &self.config.client_id)
                .append_pair("redirect_uri", redirect_uri)
                .append_pair("scope", &self.config.scopes.join(" "))
                .append_pair("state", &state)
                .append_pair("nonce", &nonce)
                .append_pair("code_challenge", &pkce.challenge)
                .append_pair("code_challenge_method", "S256");
            if let Some(prompt) = options.prompt.as_deref().filter(|p| !p.is_empty()) {
                query.append_pair("prompt", prompt);
            }
            if let Some(hint) = options.login_hint.as_deref().filter(|h| !h.is_empty()) {
                query.append_pair("login_hint", hint);
            }
            if let Some(provider) = options.idp_hint {
                query.append_pair("idp_hint", provider.as_str());
            }
            if let Some(resource) = &self.config.resource {
                query.append_pair("resource", resource);
            }
        }
        Ok(AuthorizationRequest {
            url,
            redirect_uri: redirect_uri.to_string(),
            state,
            nonce,
            code_verifier: pkce.verifier,
        })
    }

    /// Finishes a sign-in with the callback URL the browser was sent to. Checks `state` first (a
    /// callback this request did not start stops here, before any exchange), then `iss`, then
    /// exchanges the code with the verifier and no secret, verifies the id_token, stores the
    /// refresh token and fetches userinfo.
    pub async fn complete_authorization(
        &self,
        request: &AuthorizationRequest,
        callback: &Url,
    ) -> Result<User> {
        let discovery = self.discovery().await?;
        let mut params: HashMap<String, String> = HashMap::new();
        for (key, value) in callback.query_pairs() {
            let key = key.into_owned();
            if params.insert(key.clone(), value.into_owned()).is_some()
                && matches!(
                    key.as_str(),
                    "code" | "state" | "iss" | "error" | "error_description"
                )
            {
                return Err(Error::Authorization {
                    error: "invalid_request".into(),
                    description: Some(format!("duplicate {key} parameter in callback")),
                });
            }
        }
        if params.get("state").map(String::as_str) != Some(request.state.as_str()) {
            return Err(Error::StateMismatch);
        }
        match params.get("iss") {
            Some(iss) if iss.trim_end_matches('/') != discovery.issuer.trim_end_matches('/') => {
                return Err(Error::IssuerMismatch {
                    expected: discovery.issuer.clone(),
                    found: Some(iss.clone()),
                });
            }
            None if discovery.authorization_response_iss_parameter_supported => {
                return Err(Error::IssuerMismatch {
                    expected: discovery.issuer.clone(),
                    found: None,
                });
            }
            _ => {}
        }
        if let Some(error) = params.get("error") {
            return Err(Error::Authorization {
                error: error.clone(),
                description: params.get("error_description").cloned(),
            });
        }
        let Some(code) = params.get("code").filter(|c| !c.is_empty()) else {
            return Err(Error::Authorization {
                error: "invalid_request".into(),
                description: Some("the callback has no code".into()),
            });
        };
        let tokens = self
            .token_request(&self.with_resource(vec![
                ("grant_type", "authorization_code"),
                ("code", code),
                ("redirect_uri", &request.redirect_uri),
                ("client_id", &self.config.client_id),
                ("code_verifier", &request.code_verifier),
            ]))
            .await?;
        self.accept_sign_in(tokens, Some(&request.nonce)).await
    }

    /// Whether Remy ID offers the token-exchange grant native sign-in needs (its discovery
    /// document lists it in `grant_types_supported`).
    pub async fn offers_token_exchange(&self) -> Result<bool> {
        Ok(self
            .discovery()
            .await?
            .grant_types_supported
            .iter()
            .any(|g| g == TOKEN_EXCHANGE_GRANT))
    }

    /// Trades a native provider credential for Remy ID tokens with the token-exchange grant, as a
    /// public client, then lands where a code exchange does: id_token checks, the keychain,
    /// userinfo. `nonce` must be the one whose [`ProviderNonce::hash`] the provider was given.
    /// [`Error::Unsupported`] when Remy ID does not offer the grant.
    pub async fn sign_in_with_provider(
        &self,
        credential: ProviderCredential,
        nonce: &ProviderNonce,
    ) -> Result<User> {
        if !self.offers_token_exchange().await? {
            return Err(Error::Unsupported(format!(
                "Remy ID at {} does not offer native sign-in (the token-exchange grant) yet",
                self.config.issuer_str()
            )));
        }
        let scope = self.config.scopes.join(" ");
        let (subject_token, subject_token_type, name) = match &credential {
            ProviderCredential::Apple {
                authorization_code,
                name,
            } => (
                authorization_code.as_str(),
                APPLE_CODE_TOKEN_TYPE,
                name.as_deref(),
            ),
            ProviderCredential::Google { id_token } => {
                (id_token.as_str(), ID_TOKEN_TOKEN_TYPE, None)
            }
        };
        let mut form = vec![
            ("grant_type", TOKEN_EXCHANGE_GRANT),
            ("client_id", self.config.client_id.as_str()),
            ("subject_token", subject_token),
            ("subject_token_type", subject_token_type),
            ("nonce", nonce.raw()),
            ("scope", scope.as_str()),
        ];
        if let Some(name) = name.map(str::trim).filter(|n| !n.is_empty()) {
            form.push(("name", name));
        }
        let tokens = self.token_request(&self.with_resource(form)).await?;
        let is_new = tokens.remy_identity_created == Some(true);
        // Remy ID's id_token from this grant is checked like any other (issuer, audience = this
        // client, expiry, signature); the nonce was the provider token's, checked by Remy ID.
        let user = self.accept_sign_in(tokens, None).await?;
        // Only the returned user says so: the session's user (current_user) stays false.
        Ok(User { is_new, ..user })
    }

    /// A valid access token: the one in memory while it has more than `refresh_margin` left,
    /// otherwise a refreshed one (`force_refresh`: always refresh, e.g. after an API said 401).
    /// [`Error::SignedOut`] when there is no session or Remy ID refused the refresh token.
    pub async fn access_token(&self, force_refresh: bool) -> Result<String> {
        let mut state = self.session.lock().await;
        self.load(&mut state).await?;
        if !force_refresh
            && let Some(access) = &state.access
            && access.expires_at > Instant::now() + self.config.refresh_margin
        {
            return Ok(access.token.clone());
        }
        self.refresh(&mut state).await?;
        state
            .access
            .as_ref()
            .map(|a| a.token.clone())
            .ok_or_else(|| Error::signed_out("no access token"))
    }

    /// The signed-in person, or `None`. After a restart this restores the session from the
    /// keychain (a refresh, then userinfo). [`Error::Network`] when a stored session could not be
    /// checked because Remy ID is unreachable; it stays stored.
    pub async fn current_user(&self) -> Result<Option<User>> {
        let mut state = self.session.lock().await;
        self.load(&mut state).await?;
        if let Some(user) = &state.user {
            return Ok(Some(user.clone()));
        }
        if state.stored.is_none() && state.access.is_none() {
            return Ok(None);
        }
        let access_valid = state
            .access
            .as_ref()
            .is_some_and(|a| a.expires_at > Instant::now() + self.config.refresh_margin);
        if !access_valid {
            match self.refresh(&mut state).await {
                Ok(()) => {}
                Err(e) if e.is_signed_out() => return Ok(None),
                Err(e) => return Err(e),
            }
        }
        let user = self.fetch_user(&mut state).await?;
        Ok(Some(user))
    }

    /// True when a session is stored (no network: says nothing about whether Remy ID still
    /// accepts it).
    pub async fn has_session(&self) -> Result<bool> {
        let mut state = self.session.lock().await;
        self.load(&mut state).await?;
        Ok(state.stored.is_some() || state.access.is_some())
    }

    /// Signs out: revokes the refresh token at Remy ID (which also ends its access tokens),
    /// deletes it from the keychain and forgets the session. The local session ends even when
    /// Remy ID cannot be reached; `revoked` says whether Remy ID confirmed.
    pub async fn sign_out(&self) -> Result<SignOutOutcome> {
        let mut state = self.session.lock().await;
        self.load(&mut state).await?;
        let token = match (&state.stored, &state.access) {
            (Some(stored), _) => Some((stored.refresh_token.clone(), "refresh_token")),
            (None, Some(access)) => Some((access.token.clone(), "access_token")),
            (None, None) => None,
        };
        let mut revoked = false;
        if let Some((token, hint)) = token {
            match self.revoke(&token, hint).await {
                Ok(()) => revoked = true,
                Err(e) => log::warn!("remy-id: revoking on sign-out failed: {e}"),
            }
        }
        *state = SessionState {
            loaded: true,
            ..SessionState::default()
        };
        self.store_delete().await?;
        Ok(SignOutOutcome { revoked })
    }

    // --- internals ---------------------------------------------------------------------------

    /// Reads the keychain once per run. A token stored for another issuer or client id, or in an
    /// unknown format, is deleted and never sent.
    async fn load(&self, state: &mut SessionState) -> Result<()> {
        if state.loaded {
            return Ok(());
        }
        let secret = self.store_call(|s| s.load()).await?;
        state.stored = match secret.map(|s| serde_json::from_str::<StoredSession>(&s)) {
            None => None,
            Some(Ok(stored))
                if stored.v == 1
                    && stored.issuer == self.config.issuer_str()
                    && stored.client_id == self.config.client_id =>
            {
                Some(stored)
            }
            Some(_) => {
                log::warn!("remy-id: dropping a stored session for another issuer or client");
                self.store_delete().await?;
                None
            }
        };
        state.loaded = true;
        Ok(())
    }

    /// Refreshes with the stored refresh token. Rotation: the new refresh token is written to the
    /// keychain before the new access token is used. `invalid_grant` (expired, revoked, or a
    /// replay that revoked the family) and a client Remy ID no longer knows sign the person out.
    async fn refresh(&self, state: &mut SessionState) -> Result<()> {
        let Some(stored) = state.stored.clone() else {
            state.access = None;
            state.user = None;
            return Err(Error::signed_out("nobody is signed in"));
        };
        let result = self
            .token_request(&self.with_resource(vec![
                ("grant_type", "refresh_token"),
                ("refresh_token", &stored.refresh_token),
                ("client_id", &self.config.client_id),
            ]))
            .await;
        let tokens = match result {
            Ok(tokens) => tokens,
            Err(Error::Token {
                error, description, ..
            }) if matches!(
                error.as_str(),
                "invalid_grant" | "invalid_client" | "unauthorized_client"
            ) =>
            {
                *state = SessionState {
                    loaded: true,
                    ..SessionState::default()
                };
                self.store_delete().await?;
                return Err(Error::signed_out(format!(
                    "Remy ID refused the refresh token ({error}{})",
                    description.map(|d| format!(": {d}")).unwrap_or_default()
                )));
            }
            Err(e) => return Err(e),
        };
        check_bearer(&tokens)?;
        // Persist the rotated refresh token before verifying the id_token (which may need a
        // network JWKS fetch): Remy ID has already retired the old refresh token, so losing the
        // new one on a transient JWKS failure would trigger reuse revocation on the next retry.
        let expected_sub = stored.sub.clone();
        if let Some(rotated) = &tokens.refresh_token {
            let next = StoredSession {
                refresh_token: rotated.clone(),
                ..stored
            };
            state.stored = Some(next.clone());
            if let Err(e) = self.store_save(&next).await {
                log::error!("remy-id: could not store the rotated refresh token: {e}");
            }
        }
        if let Some(id_token) = &tokens.id_token
            && let Err(e) = self
                .verify_id_token(id_token, None, Some(&expected_sub))
                .await
        {
            if matches!(e, Error::IdToken(jwt::TokenError::Subject)) {
                *state = SessionState {
                    loaded: true,
                    ..SessionState::default()
                };
                let _ = self.store_delete().await;
            }
            return Err(e);
        }
        state.access = Some(access_from(&tokens));
        Ok(())
    }

    /// Lands a fresh sign-in: id_token checks (with the nonce), userinfo (before persisting),
    /// keychain, memory.
    async fn accept_sign_in(&self, tokens: TokenResponse, nonce: Option<&str>) -> Result<User> {
        check_bearer(&tokens)?;
        let id_token = tokens.id_token.as_deref().ok_or_else(|| Error::Token {
            status: 200,
            error: "invalid_response".into(),
            description: Some("no id_token (is openid in the scopes?)".into()),
        })?;
        let claims = self.verify_id_token(id_token, nonce, None).await?;
        let mut state = self.session.lock().await;
        // Verify userinfo matches the id_token subject before mutating the keychain or session.
        let user = self
            .fetch_user_with_token(&tokens.access_token, Some(&claims.sub))
            .await?;
        let stored = tokens.refresh_token.as_ref().map(|rt| StoredSession {
            v: 1,
            issuer: self.config.issuer_str().to_string(),
            client_id: self.config.client_id.clone(),
            sub: claims.sub.clone(),
            refresh_token: rt.clone(),
        });
        match &stored {
            Some(stored) => self.store_save(stored).await?,
            None => {
                log::warn!("remy-id: no refresh token (ask for offline_access to stay signed in)");
                self.store_delete().await?;
            }
        }
        *state = SessionState {
            loaded: true,
            stored,
            access: Some(access_from(&tokens)),
            user: Some(user.clone()),
        };
        Ok(user)
    }

    /// Userinfo with the access token in memory; `sub` must be the session's.
    async fn fetch_user(&self, state: &mut SessionState) -> Result<User> {
        let access_token = state
            .access
            .as_ref()
            .ok_or_else(|| Error::signed_out("no access token"))?
            .token
            .clone();
        let expected_sub = state.stored.as_ref().map(|s| s.sub.clone());
        let user = self
            .fetch_user_with_token(&access_token, expected_sub.as_deref())
            .await?;
        state.user = Some(user.clone());
        Ok(user)
    }

    async fn fetch_user_with_token(
        &self,
        access_token: &str,
        expected_sub: Option<&str>,
    ) -> Result<User> {
        let discovery = self.discovery().await?;
        let endpoint = discovery
            .userinfo_endpoint
            .clone()
            .ok_or_else(|| Error::UserInfo("discovery has no userinfo_endpoint".into()))?;
        let res = self
            .http
            .get(endpoint)
            .bearer_auth(access_token)
            .header(reqwest::header::ACCEPT, "application/json")
            .send()
            .await?;
        if !res.status().is_success() {
            return Err(Error::UserInfo(format!("HTTP {}", res.status())));
        }
        let info: UserInfo = res
            .json()
            .await
            .map_err(|e| Error::UserInfo(e.to_string()))?;
        if info.sub.is_empty() {
            return Err(Error::UserInfo("userinfo has no sub".into()));
        }
        if let Some(expected) = expected_sub
            && expected != info.sub
        {
            return Err(Error::UserInfo("answered for another subject".into()));
        }
        Ok(User {
            sub: info.sub,
            email: info.email,
            email_verified: info.email_verified,
            name: info.name,
            picture: info.picture,
            locale: info.locale,
            is_new: false,
        })
    }

    async fn verify_id_token(
        &self,
        token: &str,
        nonce: Option<&str>,
        subject: Option<&str>,
    ) -> Result<IdTokenClaims> {
        let discovery = self.discovery().await?;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or_default();
        let expect = Expectations {
            issuer: &discovery.issuer,
            client_id: &self.config.client_id,
            nonce,
            subject,
            now,
            leeway: self.config.leeway.as_secs() as i64,
        };
        let jwks = self.jwks(false).await?;
        match jwt::verify(token, &jwks, &expect) {
            // A key Remy ID added since the JWKS was cached: fetch it again, once.
            Err(e) if e.is_unknown_key() => {
                let jwks = self.jwks(true).await?;
                Ok(jwt::verify(token, &jwks, &expect)?)
            }
            other => Ok(other?),
        }
    }

    async fn jwks(&self, refetch: bool) -> Result<Arc<Jwks>> {
        if !refetch
            && let Some((jwks, fetched_at)) = self.jwks.read().await.as_ref()
            && fetched_at.elapsed() < CLIENT_JWKS_TTL
        {
            return Ok(jwks.clone());
        }
        let discovery = self.discovery().await?;
        let res = self.http.get(discovery.jwks_uri.clone()).send().await?;
        if !res.status().is_success() {
            return Err(Error::Discovery(format!("jwks: HTTP {}", res.status())));
        }
        let jwks: Arc<Jwks> = Arc::new(
            res.json()
                .await
                .map_err(|e| Error::Discovery(format!("jwks: {e}")))?,
        );
        *self.jwks.write().await = Some((jwks.clone(), Instant::now()));
        Ok(jwks)
    }

    /// `form` plus the app's `resource`, when configured: every token request names it, so a
    /// session from before it was configured gets JWT access tokens from its next refresh.
    fn with_resource<'a>(&'a self, mut form: Vec<(&'a str, &'a str)>) -> Vec<(&'a str, &'a str)> {
        if let Some(resource) = &self.config.resource {
            form.push(("resource", resource));
        }
        form
    }

    async fn token_request(&self, form: &[(&str, &str)]) -> Result<TokenResponse> {
        let discovery = self.discovery().await?;
        let res = self
            .http
            .post(discovery.token_endpoint.clone())
            .header(reqwest::header::ACCEPT, "application/json")
            .form(form)
            .send()
            .await?;
        let status = res.status();
        if status.is_success() {
            return res.json().await.map_err(|e| Error::Token {
                status: status.as_u16(),
                error: "invalid_response".into(),
                description: Some(e.to_string()),
            });
        }
        let body = res.text().await.unwrap_or_default();
        let parsed = serde_json::from_str::<ErrorResponse>(&body).ok();
        Err(Error::Token {
            status: status.as_u16(),
            error: parsed
                .as_ref()
                .map(|e| e.error.clone())
                .unwrap_or_else(|| "server_error".into()),
            description: parsed.and_then(|e| e.error_description),
        })
    }

    async fn revoke(&self, token: &str, hint: &str) -> Result<()> {
        let discovery = self.discovery().await?;
        let Some(endpoint) = discovery.revocation_endpoint.clone() else {
            return Err(Error::Discovery("no revocation_endpoint".into()));
        };
        let res = self
            .http
            .post(endpoint)
            .form(&[
                ("token", token),
                ("token_type_hint", hint),
                ("client_id", &self.config.client_id),
            ])
            .send()
            .await?;
        if res.status().is_success() {
            Ok(())
        } else {
            Err(Error::Token {
                status: res.status().as_u16(),
                error: "revocation_failed".into(),
                description: None,
            })
        }
    }

    async fn store_save(&self, stored: &StoredSession) -> Result<()> {
        let secret =
            serde_json::to_string(stored).map_err(|e| Error::Storage(format!("serialize: {e}")))?;
        self.store_call(move |s| s.save(&secret)).await
    }

    async fn store_delete(&self) -> Result<()> {
        self.store_call(|s| s.delete()).await
    }

    async fn store_call<T, F>(&self, f: F) -> Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&dyn TokenStore) -> Result<T, crate::store::StoreError> + Send + 'static,
    {
        let store = self.store.clone();
        tokio::task::spawn_blocking(move || f(store.as_ref()))
            .await
            .map_err(|e| Error::Storage(e.to_string()))?
            .map_err(|e| Error::Storage(e.0))
    }
}

impl std::fmt::Debug for Client {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Client")
            .field("issuer", &self.config.issuer_str())
            .field("client_id", &self.config.client_id)
            .finish_non_exhaustive()
    }
}

fn check_bearer(tokens: &TokenResponse) -> Result<()> {
    if tokens.token_type.eq_ignore_ascii_case("bearer") {
        Ok(())
    } else {
        Err(Error::Token {
            status: 200,
            error: "invalid_response".into(),
            description: Some(format!("token_type {} is not Bearer", tokens.token_type)),
        })
    }
}

fn access_from(tokens: &TokenResponse) -> AccessToken {
    // No expires_in: assume five minutes rather than forever.
    let lifetime = Duration::from_secs(tokens.expires_in.unwrap_or(300));
    AccessToken {
        token: tokens.access_token.clone(),
        expires_at: Instant::now() + lifetime,
    }
}
