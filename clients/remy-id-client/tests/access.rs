//! Access-token verification for an app's API: the pure check against a key set
//! ([`verify_access_token`]), then [`AccessTokenVerifier`] against a fake Remy ID (discovery, the
//! JWKS kept and fetched again on an unknown `kid`).

mod common;

use std::time::Duration;

use common::{Idp, jwk, key, now, sign};
use remy_id_client::jwt::{AccessExpectations, Jwks, TokenError, verify_access_token};
use remy_id_client::{AccessTokenVerifier, Error};
use serde_json::{Value, json};
use wiremock::matchers::{method, path};
use wiremock::{Mock, ResponseTemplate};

const ISSUER: &str = "http://localhost:5174/api/auth";
const RESOURCE: &str = "api://example";
const USERINFO: &str = "http://localhost:5174/api/auth/oauth2/userinfo";

fn jwks() -> Jwks {
    serde_json::from_value(json!({ "keys": [jwk(&key(7), "k1")] })).unwrap()
}

/// Shaped like the real thing (`@better-auth/oauth-provider`'s RFC 9068 token).
fn claims(issuer: &str) -> Value {
    json!({
        "iss": issuer, "sub": "user-1", "aud": [RESOURCE, USERINFO],
        "client_id": "remy-id-example", "azp": "remy-id-example",
        "scope": "openid profile email offline_access", "sid": "s-1",
        "iat": now(), "exp": now() + 900, "jti": "j-1",
    })
}

fn header(kid: &str) -> Value {
    json!({ "alg": "EdDSA", "kid": kid, "typ": "at+jwt" })
}

fn expect() -> AccessExpectations<'static> {
    AccessExpectations {
        issuer: ISSUER,
        audience: RESOURCE,
        now: now(),
        leeway: 60,
    }
}

fn check(token: &str) -> Result<remy_id_client::AccessTokenClaims, TokenError> {
    verify_access_token(token, &jwks(), &expect())
}

fn with(patch: Value) -> String {
    let mut c = claims(ISSUER);
    c.as_object_mut()
        .unwrap()
        .extend(patch.as_object().unwrap().clone());
    sign(&key(7), header("k1"), &c)
}

#[test]
fn a_good_token_verifies_with_its_claims() {
    let c = check(&with(json!({}))).unwrap();
    assert_eq!(c.sub, "user-1");
    assert_eq!(c.client_id, "remy-id-example");
    assert_eq!(c.sid.as_deref(), Some("s-1"));
    assert!(c.has_scope("email") && !c.has_scope("admin"));
    assert_eq!(c.jti.as_deref(), Some("j-1"));
    // aud as a single string; `typ` in its long form
    assert!(check(&with(json!({ "aud": RESOURCE }))).is_ok());
    let long = sign(
        &key(7),
        json!({ "alg": "EdDSA", "kid": "k1", "typ": "application/at+jwt" }),
        &claims(ISSUER),
    );
    assert!(check(&long).is_ok());
}

#[test]
fn another_audience_is_refused() {
    assert_eq!(
        check(&with(json!({ "aud": ["api://other", USERINFO] }))),
        Err(TokenError::Audience)
    );
}

#[test]
fn an_expired_token_is_refused_past_the_leeway() {
    assert_eq!(
        check(&with(json!({ "exp": now() - 61 }))),
        Err(TokenError::Expired)
    );
    // within the leeway it still passes (clock skew)
    assert!(check(&with(json!({ "exp": now() - 30 }))).is_ok());
    assert_eq!(
        check(&with(json!({ "nbf": now() + 120 }))),
        Err(TokenError::NotYetValid)
    );
}

#[test]
fn a_key_the_jwks_lacks_is_an_unknown_key() {
    let other = sign(&key(9), header("k2"), &claims(ISSUER));
    let err = check(&other).unwrap_err();
    assert_eq!(err, TokenError::UnknownKey(Some("k2".into())));
    assert!(err.is_unknown_key());
    // the kid of a known key, signed by another: a bad signature, not a rotation
    let forged = sign(&key(9), header("k1"), &claims(ISSUER));
    assert_eq!(check(&forged), Err(TokenError::Signature));
}

#[test]
fn an_id_token_or_other_jwt_is_not_an_access_token() {
    for typ in [json!("JWT"), json!(null)] {
        let t = sign(
            &key(7),
            json!({ "alg": "EdDSA", "kid": "k1", "typ": typ }),
            &claims(ISSUER),
        );
        assert!(matches!(check(&t), Err(TokenError::Type(_))), "{typ}");
    }
    let hs = sign(
        &key(7),
        json!({ "alg": "HS256", "kid": "k1", "typ": "at+jwt" }),
        &claims(ISSUER),
    );
    assert_eq!(check(&hs), Err(TokenError::Algorithm("HS256".into())));
}

#[test]
fn another_issuer_is_refused() {
    let mut c = claims("https://evil.example/api/auth");
    c["aud"] = json!(RESOURCE);
    assert!(matches!(
        check(&sign(&key(7), header("k1"), &c)),
        Err(TokenError::Issuer { .. })
    ));
}

async fn jwks_fetches(idp: &Idp) -> usize {
    idp.requests_to("/api/auth/jwks").await.len()
}

#[tokio::test]
async fn the_verifier_finds_the_jwks_and_keeps_it() {
    let idp = Idp::start().await;
    // configured with the origin, as apps usually are
    let verifier = AccessTokenVerifier::new(&idp.server.uri(), RESOURCE).unwrap();
    let token = sign(&idp.key, header("k1"), &claims(&idp.issuer));
    for _ in 0..3 {
        assert_eq!(verifier.verify(&token).await.unwrap().sub, "user-1");
    }
    assert_eq!(jwks_fetches(&idp).await, 1);
    let wrong = {
        let mut c = claims(&idp.issuer);
        c["aud"] = json!("api://other");
        sign(&idp.key, header("k1"), &c)
    };
    let err = verifier.verify(&wrong).await.unwrap_err();
    assert!(
        matches!(err, Error::AccessToken(TokenError::Audience)),
        "{err}"
    );
    assert_eq!(err.code(), "access_token");
}

#[tokio::test]
async fn made_up_kids_cause_no_fetch_within_the_cooldown() {
    let idp = Idp::start().await;
    let verifier = AccessTokenVerifier::new(&idp.issuer, RESOURCE).unwrap();
    verifier
        .verify(&sign(&idp.key, header("k1"), &claims(&idp.issuer)))
        .await
        .unwrap();
    let unknown = sign(&key(3), header("k-unknown"), &claims(&idp.issuer));
    for _ in 0..5 {
        let err = verifier.verify(&unknown).await.unwrap_err();
        assert!(
            matches!(err, Error::AccessToken(TokenError::UnknownKey(_))),
            "{err}"
        );
    }
    assert_eq!(jwks_fetches(&idp).await, 1);
}

#[tokio::test]
async fn an_unknown_kid_fetches_the_jwks_again_after_the_cooldown() {
    let idp = Idp::start().await;
    let verifier = AccessTokenVerifier::new(&idp.issuer, RESOURCE)
        .unwrap()
        .with_refetch_cooldown(Duration::ZERO);
    verifier
        .verify(&sign(&idp.key, header("k1"), &claims(&idp.issuer)))
        .await
        .unwrap();
    assert_eq!(jwks_fetches(&idp).await, 1);
    // The key appears in the JWKS only after the verifier first fetched it.
    let k2 = key(9);
    Mock::given(method("GET"))
        .and(path("/api/auth/jwks"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({ "keys": [jwk(&idp.key, "k1"), jwk(&k2, "k2")] })),
        )
        .with_priority(1)
        .mount(&idp.server)
        .await;
    let rotated = sign(&k2, header("k2"), &claims(&idp.issuer));
    assert_eq!(verifier.verify(&rotated).await.unwrap().sub, "user-1");
    assert_eq!(jwks_fetches(&idp).await, 2);
}

#[tokio::test]
async fn a_revoked_key_stops_verifying_once_the_jwks_is_fetched_again() {
    let idp = Idp::start().await;
    let verifier = AccessTokenVerifier::new(&idp.issuer, RESOURCE)
        .unwrap()
        .with_jwks_ttl(Duration::ZERO);
    let token = sign(&idp.key, header("k1"), &claims(&idp.issuer));
    verifier.verify(&token).await.unwrap();
    // Remy ID revokes k1 (keys.revoke): the JWKS no longer has it.
    Mock::given(method("GET"))
        .and(path("/api/auth/jwks"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({ "keys": [jwk(&key(9), "k2")] })),
        )
        .with_priority(1)
        .mount(&idp.server)
        .await;
    let err = verifier.verify(&token).await.unwrap_err();
    assert!(
        matches!(err, Error::AccessToken(TokenError::UnknownKey(_))),
        "{err}"
    );
}

#[tokio::test]
async fn while_remy_id_is_unreachable_the_last_jwks_is_used() {
    let idp = Idp::start().await;
    let verifier = AccessTokenVerifier::new(&idp.issuer, RESOURCE)
        .unwrap()
        .with_jwks_ttl(Duration::ZERO);
    let token = sign(&idp.key, header("k1"), &claims(&idp.issuer));
    verifier.verify(&token).await.unwrap();
    Mock::given(method("GET"))
        .and(path("/api/auth/jwks"))
        .respond_with(ResponseTemplate::new(503))
        .with_priority(1)
        .mount(&idp.server)
        .await;
    assert!(verifier.verify(&token).await.is_ok());
}

#[test]
fn the_verifier_refuses_bad_settings() {
    assert!(AccessTokenVerifier::new("http://remy-id.example.net", RESOURCE).is_err());
    assert!(AccessTokenVerifier::new("https://remy-id.example.net?x=1", RESOURCE).is_err());
    assert!(AccessTokenVerifier::new("https://remy-id.example.net#frag", RESOURCE).is_err());
    assert!(AccessTokenVerifier::new("https://remy-id.example.net", "example").is_err());
    assert!(AccessTokenVerifier::new("https://remy-id.example.net", RESOURCE).is_ok());
}
