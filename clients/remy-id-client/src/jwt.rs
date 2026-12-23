//! id_token verification against Remy ID's JWKS (`/api/auth/jwks`).
//!
//! Remy ID signs id_tokens with EdDSA over Ed25519 only (`id_token_signing_alg_values_supported:
//! ["EdDSA"]`), so that is the only algorithm accepted here: `none`, HMAC and the RSA/EC families
//! are refused before any key is looked up. The checks follow OpenID Connect Core §3.1.3.7.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use ed25519_dalek::{Signature, VerifyingKey};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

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
    pub fn contains(&self, client_id: &str) -> bool {
        match self {
            Audience::One(aud) => aud == client_id,
            Audience::Many(auds) => auds.iter().any(|aud| aud == client_id),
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

/// What the token must say.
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

/// Why an id_token was refused.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[non_exhaustive]
pub enum IdTokenError {
    #[error("not a compact JWS")]
    Malformed,
    #[error("alg {0:?} is not accepted (Remy ID signs with EdDSA)")]
    Algorithm(String),
    #[error("critical header extensions are not supported")]
    CriticalHeader,
    #[error("no Ed25519 signing key {0:?} in the JWKS")]
    UnknownKey(Option<String>),
    #[error("the JWKS key is not a usable Ed25519 key")]
    BadKey,
    #[error("the signature does not verify")]
    Signature,
    #[error("iss is {found}, expected {expected}")]
    Issuer { expected: String, found: String },
    #[error("aud does not contain this app's client_id")]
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

impl IdTokenError {
    /// The key may have rotated since the JWKS was fetched: fetch it again and retry once.
    pub fn is_unknown_key(&self) -> bool {
        matches!(self, IdTokenError::UnknownKey(_))
    }
}

/// Verifies `token` against `jwks` and `expect`, and returns its claims.
pub fn verify(
    token: &str,
    jwks: &Jwks,
    expect: &Expectations<'_>,
) -> Result<IdTokenClaims, IdTokenError> {
    let mut parts = token.split('.');
    let (Some(h), Some(p), Some(s), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(IdTokenError::Malformed);
    };
    let header: Header = decode_json(h)?;
    if header.alg != "EdDSA" && header.alg != "Ed25519" {
        return Err(IdTokenError::Algorithm(header.alg));
    }
    if header.crit.is_some() {
        return Err(IdTokenError::CriticalHeader);
    }

    let key = select_key(jwks, header.kid.as_deref())?;
    let signature = B64.decode(s).map_err(|_| IdTokenError::Malformed)?;
    let signature = Signature::from_slice(&signature).map_err(|_| IdTokenError::Signature)?;
    let signed = &token[..h.len() + 1 + p.len()];
    key.verify_strict(signed.as_bytes(), &signature)
        .map_err(|_| IdTokenError::Signature)?;

    let claims: IdTokenClaims = decode_json(p)?;
    if claims.iss != expect.issuer {
        return Err(IdTokenError::Issuer {
            expected: expect.issuer.to_string(),
            found: claims.iss,
        });
    }
    if !claims.aud.contains(expect.client_id) {
        return Err(IdTokenError::Audience);
    }
    if (claims.aud.is_multiple() || claims.azp.is_some())
        && claims.azp.as_deref() != Some(expect.client_id)
    {
        return Err(IdTokenError::AuthorizedParty);
    }
    if claims.exp + expect.leeway <= expect.now {
        return Err(IdTokenError::Expired);
    }
    let future = |t: Option<i64>| t.is_some_and(|t| t - expect.leeway > expect.now);
    if future(claims.iat) || future(claims.nbf) {
        return Err(IdTokenError::NotYetValid);
    }
    if let Some(nonce) = expect.nonce
        && claims.nonce.as_deref() != Some(nonce)
    {
        return Err(IdTokenError::Nonce);
    }
    if let Some(subject) = expect.subject
        && claims.sub != subject
    {
        return Err(IdTokenError::Subject);
    }
    Ok(claims)
}

fn decode_json<T: serde::de::DeserializeOwned>(part: &str) -> Result<T, IdTokenError> {
    let bytes = B64.decode(part).map_err(|_| IdTokenError::Malformed)?;
    serde_json::from_slice(&bytes).map_err(|_| IdTokenError::Malformed)
}

/// The key named by `kid`; with no `kid`, the only Ed25519 signing key in the set.
fn select_key(jwks: &Jwks, kid: Option<&str>) -> Result<VerifyingKey, IdTokenError> {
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
    .ok_or_else(|| IdTokenError::UnknownKey(kid.map(str::to_string)))?;
    let x = B64
        .decode(jwk.x.as_deref().unwrap_or_default())
        .map_err(|_| IdTokenError::BadKey)?;
    let x: [u8; 32] = x.try_into().map_err(|_| IdTokenError::BadKey)?;
    VerifyingKey::from_bytes(&x).map_err(|_| IdTokenError::BadKey)
}
