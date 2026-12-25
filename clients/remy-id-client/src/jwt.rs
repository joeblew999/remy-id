//! JWT verification against Remy ID's JWKS (`/api/auth/jwks`): the id_token a sign-in returns
//! ([`verify`], OpenID Connect Core §3.1.3.7) and the access tokens an app's API receives
//! ([`verify_access_token`], RFC 9068).
//!
//! Remy ID signs with EdDSA over Ed25519 only (`id_token_signing_alg_values_supported:
//! ["EdDSA"]`), so that is the only algorithm accepted here: `none`, HMAC and the RSA/EC families
//! are refused before any key is looked up. These functions check one token against a key set the
//! caller holds; [`crate::AccessTokenVerifier`] fetches and caches the key set for an API.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use ed25519_dalek::{Signature, VerifyingKey};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// The `typ` header of an access token (RFC 9068 §2.1). An id_token or any other JWT Remy ID
/// signs has another, so it can't pass as an access token.
pub const ACCESS_TOKEN_TYP: &str = "at+jwt";

/// A JSON Web Key Set as served at `jwks_uri`.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct Jwks {
    #[serde(default)]
    pub keys: Vec<Jwk>,
}

/// One public key. Only OKP / Ed25519 keys are usable.
#[derive(Debug, Clone, Deserialize)]
pub struct Jwk {
    pub kty: String,
    #[serde(default)]
    pub kid: Option<String>,
    #[serde(default)]
    pub crv: Option<String>,
    #[serde(default)]
    pub x: Option<String>,
    #[serde(default)]
    pub alg: Option<String>,
    #[serde(default, rename = "use")]
    pub key_use: Option<String>,
}

#[derive(Debug, Deserialize)]
struct Header {
    alg: String,
    #[serde(default)]
    kid: Option<String>,
    #[serde(default)]
    typ: Option<String>,
    #[serde(default)]
    crit: Option<Value>,
}

/// `aud` is a string or an array of strings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Audience {
    One(String),
    Many(Vec<String>),
}

impl Audience {
    pub fn contains(&self, audience: &str) -> bool {
        match self {
            Audience::One(aud) => aud == audience,
            Audience::Many(auds) => auds.iter().any(|aud| aud == audience),
        }
    }

    fn is_multiple(&self) -> bool {
        matches!(self, Audience::Many(auds) if auds.len() > 1)
    }
}

/// The verified claims. Remy ID's id_token carries `sub`, `sid` and a few others but not `email`
/// or `name`: those come from userinfo.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IdTokenClaims {
    pub iss: String,
    pub sub: String,
    pub aud: Audience,
    pub exp: i64,
    #[serde(default)]
    pub iat: Option<i64>,
    #[serde(default)]
    pub nbf: Option<i64>,
    #[serde(default)]
    pub nonce: Option<String>,
    #[serde(default)]
    pub azp: Option<String>,
    #[serde(default)]
    pub sid: Option<String>,
    /// Every other claim, as sent.
    #[serde(flatten)]
    pub other: Map<String, Value>,
}

/// What the id_token must say.
#[derive(Debug, Clone, Copy)]
pub struct Expectations<'a> {
    /// The issuer from discovery, compared exactly.
    pub issuer: &'a str,
    /// This app's client id: must be in `aud`, and be `azp` when `aud` has several values.
    pub client_id: &'a str,
    /// The nonce this sign-in sent. `None` for tokens from a refresh, which carry none.
    pub nonce: Option<&'a str>,
    /// The subject already signed in (after a refresh the person must not change).
    pub subject: Option<&'a str>,
    /// Now, in seconds since the Unix epoch.
    pub now: i64,
    /// Allowed clock skew in seconds.
    pub leeway: i64,
}

/// The verified claims of an access token (RFC 9068 §2.2). Link your records by `sub`: Remy ID's
/// id for the person, the same in every Remy app.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AccessTokenClaims {
    pub iss: String,
    /// The person (Remy ID's user id).
    pub sub: String,
    /// The app's resource (`api://<app>`), plus Remy ID's userinfo endpoint when `openid` was
    /// granted.
    pub aud: Audience,
    pub exp: i64,
    #[serde(default)]
    pub iat: Option<i64>,
    #[serde(default)]
    pub nbf: Option<i64>,
    /// The app client the token was issued to (the native app's, or the web client's).
    pub client_id: String,
    #[serde(default)]
    pub azp: Option<String>,
    /// The granted scopes, space-separated.
    #[serde(default)]
    pub scope: Option<String>,
    /// The Remy ID session it came from, while that session lasts.
    #[serde(default)]
    pub sid: Option<String>,
    #[serde(default)]
    pub jti: Option<String>,
    /// Every other claim, as sent.
    #[serde(flatten)]
    pub other: Map<String, Value>,
}

impl AccessTokenClaims {
    /// The granted scopes.
    pub fn scopes(&self) -> impl Iterator<Item = &str> {
        self.scope.as_deref().unwrap_or_default().split_whitespace()
    }

    /// True when `scope` was granted.
    pub fn has_scope(&self, scope: &str) -> bool {
        self.scopes().any(|s| s == scope)
    }
}

/// What an access token must say.
#[derive(Debug, Clone, Copy)]
pub struct AccessExpectations<'a> {
    /// Remy ID's issuer (from discovery), compared exactly.
    pub issuer: &'a str,
    /// The app's resource, which must be in `aud`: `api://<app id>` (`bun run setup app` prints it).
    pub audience: &'a str,
    /// Now, in seconds since the Unix epoch.
    pub now: i64,
    /// Allowed clock skew in seconds.
    pub leeway: i64,
}

/// Why a token was refused.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[non_exhaustive]
pub enum TokenError {
    #[error("not a compact JWS")]
    Malformed,
    #[error("alg {0:?} is not accepted (Remy ID signs with EdDSA)")]
    Algorithm(String),
    #[error("critical header extensions are not supported")]
    CriticalHeader,
    #[error("unexpected typ header {0:?}")]
    Type(Option<String>),
    #[error("no Ed25519 signing key {0:?} in the JWKS")]
    UnknownKey(Option<String>),
    #[error("the JWKS key is not a usable Ed25519 key")]
    BadKey,
    #[error("the signature does not verify")]
    Signature,
    #[error("iss is {found}, expected {expected}")]
    Issuer { expected: String, found: String },
    #[error("aud does not contain the expected audience")]
    Audience,
    #[error("azp is not this app's client_id")]
    AuthorizedParty,
    #[error("expired")]
    Expired,
    #[error("not valid yet (iat or nbf is in the future)")]
    NotYetValid,
    #[error("nonce does not match the one this sign-in sent")]
    Nonce,
    #[error("sub is not the person already signed in")]
    Subject,
}

/// The id_token checks' name for [`TokenError`].
pub type IdTokenError = TokenError;

impl TokenError {
    /// The key may have rotated since the JWKS was fetched: fetch it again and retry once.
    pub fn is_unknown_key(&self) -> bool {
        matches!(self, TokenError::UnknownKey(_))
    }
}

/// Verifies id_token `token` against `jwks` and `expect`, and returns its claims.
pub fn verify(
    token: &str,
    jwks: &Jwks,
    expect: &Expectations<'_>,
) -> Result<IdTokenClaims, TokenError> {
    let claims: IdTokenClaims = verified_payload(token, jwks, TypCheck::IdToken)?;
    if claims.sub.is_empty() {
        return Err(TokenError::Malformed);
    }
    check_issuer(&claims.iss, expect.issuer)?;
    if !claims.aud.contains(expect.client_id) {
        return Err(TokenError::Audience);
    }
    if (claims.aud.is_multiple() || claims.azp.is_some())
        && claims.azp.as_deref() != Some(expect.client_id)
    {
        return Err(TokenError::AuthorizedParty);
    }
    check_times(
        claims.exp,
        claims.iat,
        claims.nbf,
        expect.now,
        expect.leeway,
    )?;
    if let Some(nonce) = expect.nonce
        && claims.nonce.as_deref() != Some(nonce)
    {
        return Err(TokenError::Nonce);
    }
    if let Some(subject) = expect.subject
        && claims.sub != subject
    {
        return Err(TokenError::Subject);
    }
    Ok(claims)
}

/// Verifies access token `token` against `jwks` and `expect` (RFC 9068 §4: `typ` at+jwt, EdDSA
/// signature by a key in the set, `iss`, `aud`, `exp`, `nbf`/`iat`), and returns its claims. Which
/// scopes or clients an endpoint takes is the app's to decide, on the returned claims.
pub fn verify_access_token(
    token: &str,
    jwks: &Jwks,
    expect: &AccessExpectations<'_>,
) -> Result<AccessTokenClaims, TokenError> {
    let claims: AccessTokenClaims =
        verified_payload(token, jwks, TypCheck::Exact(ACCESS_TOKEN_TYP))?;
    if claims.sub.is_empty() {
        return Err(TokenError::Malformed);
    }
    check_issuer(&claims.iss, expect.issuer)?;
    if !claims.aud.contains(expect.audience) {
        return Err(TokenError::Audience);
    }
    check_times(
        claims.exp,
        claims.iat,
        claims.nbf,
        expect.now,
        expect.leeway,
    )?;
    Ok(claims)
}

enum TypCheck<'a> {
    /// Absent, or `"JWT"` / `"application/jwt"` — never `at+jwt` or `secevent+jwt`.
    IdToken,
    /// Required exact media subtype (case-insensitive, with or without `application/`).
    Exact(&'a str),
}

/// The header checks and the signature, then the payload.
fn verified_payload<T: DeserializeOwned>(
    token: &str,
    jwks: &Jwks,
    typ: TypCheck<'_>,
) -> Result<T, TokenError> {
    let mut parts = token.split('.');
    let (Some(h), Some(p), Some(s), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(TokenError::Malformed);
    };
    let header: Header = decode_json(h)?;
    if header.alg != "EdDSA" && header.alg != "Ed25519" {
        return Err(TokenError::Algorithm(header.alg));
    }
    if header.crit.is_some() {
        return Err(TokenError::CriticalHeader);
    }
    match typ {
        TypCheck::IdToken => {
            if let Some(raw) = header.typ.as_deref() {
                let found = raw.to_ascii_lowercase();
                if found.strip_prefix("application/").unwrap_or(&found) != "jwt" {
                    return Err(TokenError::Type(header.typ));
                }
            }
        }
        TypCheck::Exact(expected) => {
            let found = header
                .typ
                .as_deref()
                .unwrap_or_default()
                .to_ascii_lowercase();
            if found.strip_prefix("application/").unwrap_or(&found) != expected {
                return Err(TokenError::Type(header.typ));
            }
        }
    }

    let key = select_key(jwks, header.kid.as_deref())?;
    let signature = B64.decode(s).map_err(|_| TokenError::Malformed)?;
    let signature = Signature::from_slice(&signature).map_err(|_| TokenError::Signature)?;
    let signed = &token[..h.len() + 1 + p.len()];
    key.verify_strict(signed.as_bytes(), &signature)
        .map_err(|_| TokenError::Signature)?;
    decode_json(p)
}

fn check_issuer(found: &str, expected: &str) -> Result<(), TokenError> {
    if found == expected {
        Ok(())
    } else {
        Err(TokenError::Issuer {
            expected: expected.to_string(),
            found: found.to_string(),
        })
    }
}

fn check_times(
    exp: i64,
    iat: Option<i64>,
    nbf: Option<i64>,
    now: i64,
    leeway: i64,
) -> Result<(), TokenError> {
    if exp.saturating_add(leeway) <= now {
        return Err(TokenError::Expired);
    }
    let future = |t: Option<i64>| t.is_some_and(|t| t.saturating_sub(leeway) > now);
    if future(iat) || future(nbf) {
        return Err(TokenError::NotYetValid);
    }
    Ok(())
}

fn decode_json<T: DeserializeOwned>(part: &str) -> Result<T, TokenError> {
    let bytes = B64.decode(part).map_err(|_| TokenError::Malformed)?;
    serde_json::from_slice(&bytes).map_err(|_| TokenError::Malformed)
}

/// The key named by `kid`; with no `kid`, the only Ed25519 signing key in the set.
fn select_key(jwks: &Jwks, kid: Option<&str>) -> Result<VerifyingKey, TokenError> {
    let usable = |k: &&Jwk| {
        k.kty == "OKP"
            && k.crv.as_deref() == Some("Ed25519")
            && k.key_use.as_deref().is_none_or(|u| u == "sig")
            && k.alg
                .as_deref()
                .is_none_or(|a| a == "EdDSA" || a == "Ed25519")
    };
    let candidates: Vec<&Jwk> = jwks.keys.iter().filter(usable).collect();
    let jwk = match kid {
        Some(kid) => candidates
            .into_iter()
            .find(|k| k.kid.as_deref() == Some(kid)),
        None if candidates.len() == 1 => candidates.into_iter().next(),
        None => None,
    }
    .ok_or_else(|| TokenError::UnknownKey(kid.map(str::to_string)))?;
    let x = B64
        .decode(jwk.x.as_deref().unwrap_or_default())
        .map_err(|_| TokenError::BadKey)?;
    let x: [u8; 32] = x.try_into().map_err(|_| TokenError::BadKey)?;
    VerifyingKey::from_bytes(&x).map_err(|_| TokenError::BadKey)
}
