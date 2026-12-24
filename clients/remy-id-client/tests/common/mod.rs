//! A fake Remy ID on wiremock: discovery, JWKS, token, userinfo, revocation, with id_tokens
//! signed by a test Ed25519 key, shaped like the real one (issuer `<origin>/api/auth`, EdDSA,
//! `iss` on the redirect).

#![allow(dead_code)]

use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use ed25519_dalek::{Signer, SigningKey};
use remy_id_client::{AuthorizationRequest, Client, Config, MemoryStore, TokenStore, Url};
use serde_json::{Value, json};
use wiremock::matchers::{body_string_contains, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

pub const CLIENT_ID: &str = "remy-id-example";
pub const REDIRECT: &str = "net.ubuntusoftware.remyid.example:/oauth/callback";

pub struct Idp {
    pub server: MockServer,
    pub key: SigningKey,
    pub issuer: String,
}

pub fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
}

pub fn key(seed: u8) -> SigningKey {
    SigningKey::from_bytes(&[seed; 32])
}

pub fn jwk(key: &SigningKey, kid: &str) -> Value {
    json!({
        "kty": "OKP", "crv": "Ed25519", "alg": "EdDSA", "kid": kid,
        "x": B64.encode(key.verifying_key().as_bytes()),
    })
}

/// A compact JWS signed with `key`.
pub fn sign(key: &SigningKey, header: Value, claims: &Value) -> String {
    let h = B64.encode(header.to_string());
    let p = B64.encode(claims.to_string());
    let sig = key.sign(format!("{h}.{p}").as_bytes());
    format!("{h}.{p}.{}", B64.encode(sig.to_bytes()))
}

impl Idp {
    /// Discovery (at the origin and at the issuer) and a JWKS with key `k1`.
    pub async fn start() -> Self {
        Self::start_with(false).await
    }

    /// A Remy ID that also offers the token-exchange grant (native sign-in).
    pub async fn start_offering_token_exchange() -> Self {
        Self::start_with(true).await
    }

    async fn start_with(token_exchange: bool) -> Self {
        let server = MockServer::start().await;
        let issuer = format!("{}/api/auth", server.uri());
        let key = key(7);
        let mut doc = Self::discovery_doc(&server.uri(), &issuer);
        if token_exchange {
            doc["grant_types_supported"] = json!([
                "authorization_code",
                "refresh_token",
                remy_id_client::TOKEN_EXCHANGE_GRANT
            ]);
        }
        for at in [
            "/.well-known/openid-configuration",
            "/api/auth/.well-known/openid-configuration",
        ] {
            Mock::given(method("GET"))
                .and(path(at))
                .respond_with(ResponseTemplate::new(200).set_body_json(doc.clone()))
                .mount(&server)
                .await;
        }
        Mock::given(method("GET"))
            .and(path("/api/auth/jwks"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({ "keys": [jwk(&key, "k1")] })),
            )
            .with_priority(10)
            .mount(&server)
            .await;
        Idp {
            server,
            key,
            issuer,
        }
    }

    pub fn discovery_doc(origin: &str, issuer: &str) -> Value {
        json!({
            "issuer": issuer,
            "authorization_endpoint": format!("{origin}/api/auth/oauth2/authorize"),
            "token_endpoint": format!("{origin}/api/auth/oauth2/token"),
            "userinfo_endpoint": format!("{origin}/api/auth/oauth2/userinfo"),
            "jwks_uri": format!("{origin}/api/auth/jwks"),
            "revocation_endpoint": format!("{origin}/api/auth/oauth2/revoke"),
            "code_challenge_methods_supported": ["S256"],
            "token_endpoint_auth_methods_supported": ["none", "client_secret_basic"],
            "authorization_response_iss_parameter_supported": true,
            "id_token_signing_alg_values_supported": ["EdDSA"],
        })
    }

    pub fn client(&self, store: Arc<dyn TokenStore>) -> Client {
        Client::new(Config::new(&self.server.uri(), CLIENT_ID).unwrap(), store).unwrap()
    }

    pub fn memory_client(&self) -> (Client, Arc<MemoryStore>) {
        let store = Arc::new(MemoryStore::new());
        (self.client(store.clone()), store)
    }

    /// Claims of a valid id_token for `sub`, with `nonce` if given.
    pub fn claims(&self, sub: &str, nonce: Option<&str>) -> Value {
        let mut c = json!({
            "iss": self.issuer, "sub": sub, "aud": CLIENT_ID, "azp": CLIENT_ID,
            "exp": now() + 3600, "iat": now(), "sid": "s1",
        });
        if let Some(n) = nonce {
            c["nonce"] = json!(n);
        }
        c
    }

    pub fn id_token(&self, claims: &Value) -> String {
        sign(
            &self.key,
            json!({ "alg": "EdDSA", "kid": "k1", "typ": "JWT" }),
            claims,
        )
    }

    pub fn tokens(
        &self,
        access: &str,
        refresh: Option<&str>,
        id_token: Option<String>,
        expires_in: u64,
    ) -> Value {
        let mut t = json!({ "access_token": access, "token_type": "Bearer", "expires_in": expires_in, "scope": "openid profile email offline_access" });
        if let Some(r) = refresh {
            t["refresh_token"] = json!(r);
        }
        if let Some(i) = id_token {
            t["id_token"] = json!(i);
        }
        t
    }

    pub async fn mount_userinfo(&self, sub: &str) {
        Mock::given(method("GET"))
            .and(path("/api/auth/oauth2/userinfo"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "sub": sub, "email": "admin@remy-id.test", "email_verified": true, "name": "Admin",
            })))
            .mount(&self.server)
            .await;
    }

    /// Answers the code exchange for `request` (its nonce in the id_token).
    pub async fn mount_code_exchange(
        &self,
        request: &AuthorizationRequest,
        sub: &str,
        refresh: &str,
        expires_in: u64,
    ) {
        self.mount_code_exchange_for(request.url(), sub, refresh, expires_in)
            .await;
    }

    /// Answers the code exchange for the sign-in that opened `authorize_url` (its nonce in the
    /// id_token).
    pub async fn mount_code_exchange_for(
        &self,
        authorize_url: &Url,
        sub: &str,
        refresh: &str,
        expires_in: u64,
    ) {
        let nonce = query(authorize_url, "nonce").unwrap();
        let body = self.tokens(
            "access-1",
            Some(refresh),
            Some(self.id_token(&self.claims(sub, Some(&nonce)))),
            expires_in,
        );
        Mock::given(method("POST"))
            .and(path("/api/auth/oauth2/token"))
            .and(body_string_contains("grant_type=authorization_code"))
            .respond_with(ResponseTemplate::new(200).set_body_json(body))
            .mount(&self.server)
            .await;
    }

    /// Answers the token exchange (native sign-in) for `sub`: Remy ID's own tokens, its id_token
    /// without a nonce (the nonce belonged to the provider's token).
    pub async fn mount_token_exchange(&self, sub: &str, refresh: &str) {
        self.mount_token_exchange_as(sub, refresh, false).await;
    }

    /// The same, with `remy_identity_created: true` when `created` (the sign-in made the Remy ID).
    pub async fn mount_token_exchange_as(&self, sub: &str, refresh: &str, created: bool) {
        let mut body = self.tokens(
            "access-native",
            Some(refresh),
            Some(self.id_token(&self.claims(sub, None))),
            3600,
        );
        if created {
            body["remy_identity_created"] = json!(true);
        }
        Mock::given(method("POST"))
            .and(path("/api/auth/oauth2/token"))
            .and(body_string_contains(
                "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Atoken-exchange",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(body))
            .mount(&self.server)
            .await;
    }

    /// The redirect Remy ID sends back for `request`.
    pub fn callback(&self, request: &AuthorizationRequest, code: &str) -> Url {
        self.callback_to(request.redirect_uri(), request.state(), code)
    }

    /// The redirect Remy ID sends to `redirect_uri` with `state` and `code`.
    pub fn callback_to(&self, redirect_uri: &str, state: &str, code: &str) -> Url {
        let mut url = Url::parse(redirect_uri).unwrap();
        url.query_pairs_mut()
            .append_pair("code", code)
            .append_pair("state", state)
            .append_pair("iss", &self.issuer);
        url
    }

    /// A signed-in client: sign-in done, refresh token `refresh` stored.
    pub async fn signed_in(
        &self,
        store: Arc<dyn TokenStore>,
        refresh: &str,
        expires_in: u64,
    ) -> Client {
        let client = self.client(store);
        let request = client
            .authorization_request(REDIRECT, &Default::default())
            .await
            .unwrap();
        self.mount_code_exchange(&request, "user-1", refresh, expires_in)
            .await;
        self.mount_userinfo("user-1").await;
        client
            .complete_authorization(&request, &self.callback(&request, "code-1"))
            .await
            .unwrap();
        client
    }

    /// Form bodies the token endpoint received, in order.
    pub async fn token_requests(&self) -> Vec<Vec<(String, String)>> {
        self.requests_to("/api/auth/oauth2/token").await
    }

    pub async fn requests_to(&self, p: &str) -> Vec<Vec<(String, String)>> {
        self.server
            .received_requests()
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|r| r.url.path() == p)
            .map(|r| url::form_urlencoded::parse(&r.body).into_owned().collect())
            .collect()
    }
}

pub fn query(url: &Url, key: &str) -> Option<String> {
    url.query_pairs()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.into_owned())
}

pub fn field<'a>(form: &'a [(String, String)], key: &str) -> Option<&'a str> {
    form.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
}

/// The refresh token inside the stored session.
pub fn stored_refresh(store: &MemoryStore) -> Option<String> {
    let blob: Value = serde_json::from_str(&store.load().unwrap()?).unwrap();
    blob["refresh_token"].as_str().map(str::to_string)
}
