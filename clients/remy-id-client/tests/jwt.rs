//! id_token verification: what is accepted, and every way a token is refused.

mod common;

use common::{CLIENT_ID, jwk, key, now, sign};
use remy_id_client::jwt::{Expectations, IdTokenError, Jwks, verify};
use serde_json::{Value, json};

const ISSUER: &str = "http://localhost:5174/api/auth";

fn jwks() -> Jwks {
    serde_json::from_value(json!({ "keys": [jwk(&key(7), "k1")] })).unwrap()
}

fn claims() -> Value {
    json!({
        "iss": ISSUER, "sub": "user-1", "aud": CLIENT_ID, "exp": now() + 3600, "iat": now(),
        "nonce": "n-1", "sid": "s", "staff": false,
    })
}

fn header() -> Value {
    json!({ "alg": "EdDSA", "kid": "k1" })
}

fn expect() -> Expectations<'static> {
    Expectations {
        issuer: ISSUER,
        client_id: CLIENT_ID,
        nonce: Some("n-1"),
        subject: None,
        now: now(),
        leeway: 60,
    }
}

fn check(token: &str) -> Result<remy_id_client::jwt::IdTokenClaims, IdTokenError> {
    verify(token, &jwks(), &expect())
}

fn with(patch: Value) -> String {
    let mut c = claims();
    c.as_object_mut()
        .unwrap()
        .extend(patch.as_object().unwrap().clone());
    sign(&key(7), header(), &c)
}

#[test]
fn a_valid_token_verifies_and_keeps_its_other_claims() {
    let c = check(&sign(&key(7), header(), &claims())).unwrap();
    assert_eq!(c.sub, "user-1");
    assert_eq!(c.sid.as_deref(), Some("s"));
    assert_eq!(c.other["staff"], json!(false));
    // aud as an array with azp
    assert!(
        check(&with(
            json!({ "aud": [CLIENT_ID, "other"], "azp": CLIENT_ID })
        ))
        .is_ok()
    );
    // no kid: the only Ed25519 key
    assert!(check(&sign(&key(7), json!({ "alg": "EdDSA" }), &claims())).is_ok());
    // refresh tokens' id_tokens carry no nonce; with no nonce expected none is checked
    let mut c = claims();
    c.as_object_mut().unwrap().remove("nonce");
    let no_nonce = Expectations {
        nonce: None,
        ..expect()
    };
    assert!(verify(&sign(&key(7), header(), &c), &jwks(), &no_nonce).is_ok());
}

#[test]
fn signatures_and_algorithms() {
    // signed by another key
    assert_eq!(
        check(&sign(&key(8), header(), &claims())),
        Err(IdTokenError::Signature)
    );
    // payload swapped after signing
    let good = sign(&key(7), header(), &claims());
    let other = with(json!({ "sub": "admin" }));
    let parts: Vec<&str> = good.split('.').collect();
    let forged = format!(
        "{}.{}.{}",
        parts[0],
        other.split('.').nth(1).unwrap(),
        parts[2]
    );
    assert_eq!(check(&forged), Err(IdTokenError::Signature));
    // alg none / HMAC / RSA are refused before any key is used
    for alg in ["none", "HS256", "RS256", "ES256"] {
        let t = sign(&key(7), json!({ "alg": alg, "kid": "k1" }), &claims());
        assert_eq!(check(&t), Err(IdTokenError::Algorithm(alg.into())), "{alg}");
    }
    let unsigned = format!("{}.", good.rsplit_once('.').unwrap().0);
    assert!(check(&unsigned).is_err());
    // unknown kid (the caller fetches the JWKS again)
    let t = sign(&key(7), json!({ "alg": "EdDSA", "kid": "k9" }), &claims());
    let err = check(&t).unwrap_err();
    assert!(err.is_unknown_key());
    // critical extensions
    let t = sign(
        &key(7),
        json!({ "alg": "EdDSA", "kid": "k1", "crit": ["exp"] }),
        &claims(),
    );
    assert_eq!(check(&t), Err(IdTokenError::CriticalHeader));
    // not a JWS
    for t in ["", "a.b", "a.b.c.d", "!!.??.**"] {
        assert!(check(t).is_err(), "{t}");
    }
}

#[test]
fn claims_are_checked() {
    let cases = [
        (json!({ "iss": "https://evil.example/api/auth" }), "iss"),
        (json!({ "aud": "another-app" }), "aud"),
        (json!({ "aud": ["another-app", "x"] }), "aud"),
        (json!({ "aud": [CLIENT_ID, "x"] }), "azp"),
        (json!({ "aud": [CLIENT_ID, "x"], "azp": "x" }), "azp"),
        (json!({ "exp": now() - 61 }), "exp"),
        (json!({ "iat": now() + 3600 }), "iat"),
        (json!({ "nbf": now() + 3600 }), "nbf"),
        (json!({ "nonce": "n-2" }), "nonce"),
        (json!({ "nonce": null }), "nonce"),
    ];
    for (patch, what) in cases {
        assert!(check(&with(patch.clone())).is_err(), "{what}: {patch}");
    }
    // within the leeway
    assert!(check(&with(json!({ "exp": now() - 30 }))).is_ok());
    // empty sub is refused
    assert_eq!(
        check(&with(json!({ "sub": "" }))),
        Err(IdTokenError::Malformed)
    );
    // non-JWT typ headers (access tokens, security event tokens) cannot pass as an id_token
    for bad_typ in ["at+jwt", "application/at+jwt", "secevent+jwt"] {
        let t = sign(
            &key(7),
            json!({ "alg": "EdDSA", "kid": "k1", "typ": bad_typ }),
            &claims(),
        );
        assert!(matches!(check(&t), Err(IdTokenError::Type(_))), "{bad_typ}");
    }
    // explicit JWT typ is accepted
    assert!(
        check(&sign(
            &key(7),
            json!({ "alg": "EdDSA", "kid": "k1", "typ": "JWT" }),
            &claims(),
        ))
        .is_ok()
    );
    // after a refresh the person must not change
    let same_person = Expectations {
        subject: Some("user-1"),
        ..expect()
    };
    assert!(verify(&with(json!({})), &jwks(), &same_person).is_ok());
    let other = Expectations {
        subject: Some("user-2"),
        ..expect()
    };
    assert_eq!(
        verify(&with(json!({})), &jwks(), &other).unwrap_err(),
        IdTokenError::Subject
    );
}

#[test]
fn only_ed25519_signing_keys_are_used() {
    let k = key(7);
    let mut enc = jwk(&k, "k1");
    enc["use"] = json!("enc");
    let mut rsa = jwk(&k, "k1");
    rsa["kty"] = json!("RSA");
    let mut short = jwk(&k, "k1");
    short["x"] = json!("AAAA");
    for bad in [enc, rsa] {
        let set: Jwks = serde_json::from_value(json!({ "keys": [bad] })).unwrap();
        let err = verify(&sign(&k, header(), &claims()), &set, &expect()).unwrap_err();
        assert!(err.is_unknown_key());
    }
    let set: Jwks = serde_json::from_value(json!({ "keys": [short] })).unwrap();
    assert_eq!(
        verify(&sign(&k, header(), &claims()), &set, &expect()),
        Err(IdTokenError::BadKey)
    );
}
