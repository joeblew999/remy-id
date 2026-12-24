//! The whole client against a fake Remy ID: sign-in, callback checks, refresh with rotation,
//! replay → signed out, restore after a restart, sign-out, discovery checks.

mod common;

use std::sync::Arc;

use common::*;
use remy_id_client::{
    APPLE_CODE_TOKEN_TYPE, AuthorizeOptions, Client, Config, Error, MemoryStore, Provider,
    ProviderCredential, ProviderNonce, TOKEN_EXCHANGE_GRANT, TokenStore, jwt::IdTokenError,
    s256_challenge,
};
use serde_json::json;
use sha2::{Digest, Sha256};
use wiremock::matchers::{body_string_contains, method, path};
use wiremock::{Mock, ResponseTemplate};

#[tokio::test]
async fn authorization_url_carries_pkce_s256_state_nonce_and_offline_access() {
    let idp = Idp::start().await;
    let (client, _) = idp.memory_client();
    let options = AuthorizeOptions {
        prompt: Some("login".into()),
        login_hint: Some("admin@remy-id.test".into()),
        idp_hint: None,
    };
    let a = client
        .authorization_request(REDIRECT, &options)
        .await
        .unwrap();
    let b = client
        .authorization_request(REDIRECT, &Default::default())
        .await
        .unwrap();
    let url = a.url();
    assert_eq!(url.path(), "/api/auth/oauth2/authorize");
    assert_eq!(query(url, "response_type").as_deref(), Some("code"));
    assert_eq!(query(url, "client_id").as_deref(), Some(CLIENT_ID));
    assert_eq!(query(url, "redirect_uri").as_deref(), Some(REDIRECT));
    assert_eq!(
        query(url, "scope").as_deref(),
        Some("openid profile email offline_access")
    );
    assert_eq!(query(url, "code_challenge_method").as_deref(), Some("S256"));
    assert_eq!(query(url, "code_challenge").unwrap().len(), 43);
    assert_eq!(query(url, "prompt").as_deref(), Some("login"));
    assert_eq!(
        query(url, "login_hint").as_deref(),
        Some("admin@remy-id.test")
    );
    assert_eq!(query(url, "state").as_deref(), Some(a.state()));
    assert!(query(url, "nonce").unwrap().len() >= 22);
    // fresh secrets every time
    assert_ne!(a.state(), b.state());
    assert_ne!(query(url, "nonce"), query(b.url(), "nonce"));
    assert_ne!(
        query(url, "code_challenge"),
        query(b.url(), "code_challenge")
    );
    assert_eq!(query(b.url(), "prompt"), None);
    // the secrets never show in Debug
    assert!(!format!("{a:?}").contains(a.state()));
}

#[tokio::test]
async fn a_wrong_redirect_uri_is_refused_before_any_request() {
    let idp = Idp::start().await;
    let (client, _) = idp.memory_client();
    for uri in [
        "remy:/oauth/callback",
        "net.example.app://cb",
        "http://example.com/cb",
    ] {
        let err = client
            .authorization_request(uri, &Default::default())
            .await
            .unwrap_err();
        assert_eq!(err.code(), "config", "{uri}");
    }
}

#[tokio::test]
async fn sign_in_exchanges_the_code_as_a_public_client_and_stores_the_refresh_token() {
    let idp = Idp::start().await;
    let (client, store) = idp.memory_client();
    let request = client
        .authorization_request(REDIRECT, &Default::default())
        .await
        .unwrap();
    let challenge = query(request.url(), "code_challenge").unwrap();
    idp.mount_code_exchange(&request, "user-1", "refresh-1", 3600)
        .await;
    idp.mount_userinfo("user-1").await;

    let user = client
        .complete_authorization(&request, &idp.callback(&request, "code-1"))
        .await
        .unwrap();
    assert_eq!(user.sub, "user-1");
    assert_eq!(user.email.as_deref(), Some("admin@remy-id.test"));
    assert_eq!(user.email_verified, Some(true));
    assert_eq!(user.name.as_deref(), Some("Admin"));

    let forms = idp.token_requests().await;
    assert_eq!(forms.len(), 1);
    let form = &forms[0];
    assert_eq!(field(form, "grant_type"), Some("authorization_code"));
    assert_eq!(field(form, "code"), Some("code-1"));
    assert_eq!(field(form, "redirect_uri"), Some(REDIRECT));
    assert_eq!(field(form, "client_id"), Some(CLIENT_ID));
    assert_eq!(
        s256_challenge(field(form, "code_verifier").unwrap()),
        challenge
    );
    assert_eq!(
        field(form, "client_secret"),
        None,
        "a native app has no secret"
    );

    let blob: serde_json::Value = serde_json::from_str(&store.load().unwrap().unwrap()).unwrap();
    assert_eq!(blob["refresh_token"], "refresh-1");
    assert_eq!(blob["sub"], "user-1");
    assert_eq!(blob["client_id"], CLIENT_ID);
    assert_eq!(blob["issuer"], idp.server.uri());

    // the access token is served from memory while fresh
    assert_eq!(client.access_token(false).await.unwrap(), "access-1");
    assert_eq!(client.current_user().await.unwrap(), Some(user));
    assert_eq!(idp.token_requests().await.len(), 1);
}

#[tokio::test]
async fn a_callback_with_another_state_stops_before_any_exchange() {
    let idp = Idp::start().await;
    let (client, store) = idp.memory_client();
    let request = client
        .authorization_request(REDIRECT, &Default::default())
        .await
        .unwrap();
    let mut forged = idp.callback(&request, "code-1");
    forged.set_query(Some(&format!("code=code-1&state=other&iss={}", idp.issuer)));
    assert!(matches!(
        client.complete_authorization(&request, &forged).await,
        Err(Error::StateMismatch)
    ));
    // an error from someone else's callback is not believed either
    forged.set_query(Some("error=access_denied&state=other"));
    assert!(matches!(
        client.complete_authorization(&request, &forged).await,
        Err(Error::StateMismatch)
    ));
    assert!(idp.token_requests().await.is_empty());
    assert_eq!(store.load().unwrap(), None);
}

#[tokio::test]
async fn the_callback_must_name_the_issuer() {
    let idp = Idp::start().await;
    let (client, _) = idp.memory_client();
    let request = client
        .authorization_request(REDIRECT, &Default::default())
        .await
        .unwrap();
    let state = request.state().to_string();
    let mut callback = idp.callback(&request, "code-1");

    callback.set_query(Some(&format!("code=c&state={state}")));
    let missing = client
        .complete_authorization(&request, &callback)
        .await
        .unwrap_err();
    assert!(
        matches!(missing, Error::IssuerMismatch { found: None, .. }),
        "{missing}"
    );

    callback.set_query(Some(&format!(
        "code=c&state={state}&iss=https%3A%2F%2Fevil.example"
    )));
    let wrong = client
        .complete_authorization(&request, &callback)
        .await
        .unwrap_err();
    assert_eq!(wrong.code(), "issuer_mismatch");
    assert!(idp.token_requests().await.is_empty());
}

#[tokio::test]
async fn remy_id_errors_and_missing_codes_come_back_typed() {
    let idp = Idp::start().await;
    let (client, _) = idp.memory_client();
    let request = client
        .authorization_request(REDIRECT, &Default::default())
        .await
        .unwrap();
    let mut callback = idp.callback(&request, "x");
    let base = format!("state={}&iss={}", request.state(), idp.issuer);

    callback.set_query(Some(&format!(
        "{base}&error=access_denied&error_description=no"
    )));
    match client.complete_authorization(&request, &callback).await {
        Err(Error::Authorization { error, description }) => {
            assert_eq!(error, "access_denied");
            assert_eq!(description.as_deref(), Some("no"));
        }
        other => panic!("{other:?}"),
    }
    callback.set_query(Some(&base));
    let err = client
        .complete_authorization(&request, &callback)
        .await
        .unwrap_err();
    assert_eq!(err.code(), "authorization");
    assert!(idp.token_requests().await.is_empty());
}

#[tokio::test]
async fn an_id_token_with_another_nonce_is_refused_and_nothing_is_stored() {
    let idp = Idp::start().await;
    let (client, store) = idp.memory_client();
    let request = client
        .authorization_request(REDIRECT, &Default::default())
        .await
        .unwrap();
    let body = idp.tokens(
        "a",
        Some("r"),
        Some(idp.id_token(&idp.claims("user-1", Some("replayed-nonce")))),
        3600,
    );
    Mock::given(method("POST"))
        .and(path("/api/auth/oauth2/token"))
        .respond_with(ResponseTemplate::new(200).set_body_json(body))
        .mount(&idp.server)
        .await;
    let err = client
        .complete_authorization(&request, &idp.callback(&request, "c"))
        .await
        .unwrap_err();
    assert!(matches!(err, Error::IdToken(IdTokenError::Nonce)), "{err}");
    assert_eq!(store.load().unwrap(), None);
    assert!(!client.has_session().await.unwrap());
}

#[tokio::test]
async fn a_token_endpoint_error_on_exchange_is_typed() {
    let idp = Idp::start().await;
    let (client, _) = idp.memory_client();
    let request = client
        .authorization_request(REDIRECT, &Default::default())
        .await
        .unwrap();
    Mock::given(method("POST"))
        .and(path("/api/auth/oauth2/token"))
        .respond_with(ResponseTemplate::new(400).set_body_json(
            json!({ "error": "invalid_grant", "error_description": "code expired" }),
        ))
        .mount(&idp.server)
        .await;
    match client
        .complete_authorization(&request, &idp.callback(&request, "c"))
        .await
    {
        Err(Error::Token {
            status,
            error,
            description,
        }) => {
            assert_eq!((status, error.as_str()), (400, "invalid_grant"));
            assert_eq!(description.as_deref(), Some("code expired"));
        }
        other => panic!("{other:?}"),
    }
}

#[tokio::test]
async fn refresh_rotates_and_stores_the_new_token_before_using_it() {
    let idp = Idp::start().await;
    let store = Arc::new(MemoryStore::new());
    let client = idp.signed_in(store.clone(), "refresh-1", 3600).await;
    for (n, (sent, rotated)) in [("refresh-1", "refresh-2"), ("refresh-2", "refresh-3")]
        .into_iter()
        .enumerate()
    {
        let body = idp.tokens(
            &format!("access-{}", n + 2),
            Some(rotated),
            Some(idp.id_token(&idp.claims("user-1", None))),
            3600,
        );
        Mock::given(method("POST"))
            .and(path("/api/auth/oauth2/token"))
            .and(body_string_contains(format!("refresh_token={sent}")))
            .respond_with(ResponseTemplate::new(200).set_body_json(body))
            .up_to_n_times(1)
            .mount(&idp.server)
            .await;
        let token = client.access_token(true).await.unwrap();
        assert_eq!(token, format!("access-{}", n + 2));
        assert_eq!(stored_refresh(&store).as_deref(), Some(rotated));
    }
    let forms = idp.token_requests().await;
    let refreshes: Vec<_> = forms
        .iter()
        .filter(|f| field(f, "grant_type") == Some("refresh_token"))
        .collect();
    assert_eq!(refreshes.len(), 2);
    for form in refreshes {
        assert_eq!(field(form, "client_id"), Some(CLIENT_ID));
        assert_eq!(field(form, "client_secret"), None);
    }
}

#[tokio::test]
async fn an_expired_access_token_is_refreshed_once_for_concurrent_callers() {
    let idp = Idp::start().await;
    let store = Arc::new(MemoryStore::new());
    // expires_in 0: the sign-in's access token is already stale
    let client = Arc::new(idp.signed_in(store.clone(), "refresh-1", 0).await);
    Mock::given(method("POST"))
        .and(path("/api/auth/oauth2/token"))
        .and(body_string_contains("grant_type=refresh_token"))
        .respond_with(ResponseTemplate::new(200).set_body_json(idp.tokens(
            "fresh",
            Some("refresh-2"),
            None,
            3600,
        )))
        .expect(1)
        .mount(&idp.server)
        .await;
    let calls: Vec<_> = (0..8)
        .map(|_| {
            let c = client.clone();
            tokio::spawn(async move { c.access_token(false).await })
        })
        .collect();
    for call in calls {
        assert_eq!(call.await.unwrap().unwrap(), "fresh");
    }
    assert_eq!(stored_refresh(&store).as_deref(), Some("refresh-2"));
}

#[tokio::test]
async fn a_refused_refresh_token_signs_out_and_deletes_it() {
    // What Remy ID answers when a rotated refresh token is replayed: it revokes the whole family
    // and refuses with invalid_grant. The app must end up signed out, not retrying.
    let idp = Idp::start().await;
    let store = Arc::new(MemoryStore::new());
    let client = idp.signed_in(store.clone(), "refresh-1", 3600).await;
    Mock::given(method("POST"))
        .and(path("/api/auth/oauth2/token"))
        .and(body_string_contains("grant_type=refresh_token"))
        .respond_with(ResponseTemplate::new(400).set_body_json(
            json!({ "error": "invalid_grant", "error_description": "refresh token reused" }),
        ))
        .expect(1)
        .mount(&idp.server)
        .await;
    let err = client.access_token(true).await.unwrap_err();
    assert!(err.is_signed_out(), "{err}");
    assert_eq!(err.code(), "signed_out");
    assert_eq!(store.load().unwrap(), None);
    // signed out for good: no further requests
    assert_eq!(client.current_user().await.unwrap(), None);
    assert!(
        client
            .access_token(false)
            .await
            .unwrap_err()
            .is_signed_out()
    );
    assert!(!client.has_session().await.unwrap());
}

#[tokio::test]
async fn a_server_or_network_failure_keeps_the_session() {
    let idp = Idp::start().await;
    let store = Arc::new(MemoryStore::new());
    let client = idp.signed_in(store.clone(), "refresh-1", 3600).await;
    Mock::given(method("POST"))
        .and(path("/api/auth/oauth2/token"))
        .and(body_string_contains("grant_type=refresh_token"))
        .respond_with(ResponseTemplate::new(503).set_body_string("down"))
        .mount(&idp.server)
        .await;
    let err = client.access_token(true).await.unwrap_err();
    assert_eq!(err.code(), "token");
    assert_eq!(stored_refresh(&store).as_deref(), Some("refresh-1"));

    // Remy ID unreachable: a fresh client (an app restart) with the stored session.
    let mut doc = Idp::discovery_doc(&idp.server.uri(), &idp.issuer);
    doc["token_endpoint"] = json!("http://127.0.0.1:9/token");
    let offline = wiremock::MockServer::start().await;
    let issuer = format!("{}/api/auth", offline.uri());
    doc["issuer"] = json!(issuer);
    Mock::given(method("GET"))
        .and(path("/.well-known/openid-configuration"))
        .respond_with(ResponseTemplate::new(200).set_body_json(doc))
        .mount(&offline)
        .await;
    let blob = store
        .load()
        .unwrap()
        .unwrap()
        .replace(&idp.server.uri(), &offline.uri());
    let offline_store = Arc::new(MemoryStore::new());
    offline_store.save(&blob).unwrap();
    let restarted = Client::new(
        Config::new(&offline.uri(), CLIENT_ID).unwrap(),
        offline_store.clone(),
    )
    .unwrap();
    let err = restarted.current_user().await.unwrap_err();
    assert_eq!(err.code(), "network", "{err}");
    assert!(offline_store.load().unwrap().is_some());
}

#[tokio::test]
async fn after_a_restart_the_session_is_restored_from_the_store() {
    let idp = Idp::start().await;
    let store = Arc::new(MemoryStore::new());
    let first = idp.signed_in(store.clone(), "refresh-1", 3600).await;
    drop(first);
    Mock::given(method("POST"))
        .and(path("/api/auth/oauth2/token"))
        .and(body_string_contains("refresh_token=refresh-1"))
        .respond_with(ResponseTemplate::new(200).set_body_json(idp.tokens(
            "access-2",
            Some("refresh-2"),
            Some(idp.id_token(&idp.claims("user-1", None))),
            3600,
        )))
        .expect(1)
        .mount(&idp.server)
        .await;
    let restarted = idp.client(store.clone());
    assert!(restarted.has_session().await.unwrap());
    let user = restarted.current_user().await.unwrap().unwrap();
    assert_eq!(user.sub, "user-1");
    assert_eq!(user.email.as_deref(), Some("admin@remy-id.test"));
    assert_eq!(restarted.access_token(false).await.unwrap(), "access-2");
    assert_eq!(stored_refresh(&store).as_deref(), Some("refresh-2"));
}

#[tokio::test]
async fn a_refresh_for_another_person_is_refused() {
    let idp = Idp::start().await;
    let store = Arc::new(MemoryStore::new());
    let client = idp.signed_in(store.clone(), "refresh-1", 3600).await;
    Mock::given(method("POST"))
        .and(path("/api/auth/oauth2/token"))
        .and(body_string_contains("grant_type=refresh_token"))
        .respond_with(ResponseTemplate::new(200).set_body_json(idp.tokens(
            "a",
            Some("r2"),
            Some(idp.id_token(&idp.claims("someone-else", None))),
            3600,
        )))
        .mount(&idp.server)
        .await;
    let err = client.access_token(true).await.unwrap_err();
    assert!(
        matches!(err, Error::IdToken(IdTokenError::Subject)),
        "{err}"
    );
}

#[tokio::test]
async fn a_session_stored_for_another_issuer_or_client_is_dropped_unsent() {
    let idp = Idp::start().await;
    for (issuer, client_id) in [
        ("https://staging.example.net".to_string(), CLIENT_ID),
        (idp.server.uri(), "another-app"),
    ] {
        let store = Arc::new(MemoryStore::new());
        store
            .save(
                &json!({ "v": 1, "issuer": issuer, "client_id": client_id, "sub": "u", "refresh_token": "r" })
                    .to_string(),
            )
            .unwrap();
        let client = idp.client(store.clone());
        assert_eq!(client.current_user().await.unwrap(), None);
        assert_eq!(store.load().unwrap(), None);
    }
    let store = Arc::new(MemoryStore::new());
    store.save("not json").unwrap();
    assert_eq!(
        idp.client(store.clone()).current_user().await.unwrap(),
        None
    );
    assert_eq!(store.load().unwrap(), None);
    assert!(idp.token_requests().await.is_empty());
}

#[tokio::test]
async fn sign_out_revokes_the_refresh_token_and_deletes_it() {
    let idp = Idp::start().await;
    let store = Arc::new(MemoryStore::new());
    let client = idp.signed_in(store.clone(), "refresh-1", 3600).await;
    Mock::given(method("POST"))
        .and(path("/api/auth/oauth2/revoke"))
        .respond_with(ResponseTemplate::new(200))
        .expect(1)
        .mount(&idp.server)
        .await;
    let outcome = client.sign_out().await.unwrap();
    assert!(outcome.revoked);
    let revokes = idp.requests_to("/api/auth/oauth2/revoke").await;
    assert_eq!(field(&revokes[0], "token"), Some("refresh-1"));
    assert_eq!(field(&revokes[0], "token_type_hint"), Some("refresh_token"));
    assert_eq!(field(&revokes[0], "client_id"), Some(CLIENT_ID));
    assert_eq!(field(&revokes[0], "client_secret"), None);
    assert_eq!(store.load().unwrap(), None);
    assert!(
        client
            .access_token(false)
            .await
            .unwrap_err()
            .is_signed_out()
    );
    assert_eq!(client.current_user().await.unwrap(), None);
    // signing out again is harmless
    assert!(!client.sign_out().await.unwrap().revoked);
}

#[tokio::test]
async fn sign_out_ends_the_local_session_even_if_revocation_fails() {
    let idp = Idp::start().await;
    let store = Arc::new(MemoryStore::new());
    let client = idp.signed_in(store.clone(), "refresh-1", 3600).await;
    Mock::given(method("POST"))
        .and(path("/api/auth/oauth2/revoke"))
        .respond_with(ResponseTemplate::new(500))
        .mount(&idp.server)
        .await;
    assert!(!client.sign_out().await.unwrap().revoked);
    assert_eq!(store.load().unwrap(), None);
    assert_eq!(client.current_user().await.unwrap(), None);
}

#[tokio::test]
async fn a_rotated_signing_key_is_fetched_again_once() {
    let idp = Idp::start().await;
    let store = Arc::new(MemoryStore::new());
    let client = idp.signed_in(store.clone(), "refresh-1", 3600).await;
    // Remy ID rotates its key: the JWKS now has k2 as well, and new tokens are signed with it.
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
    let id_token = sign(
        &k2,
        json!({ "alg": "EdDSA", "kid": "k2" }),
        &idp.claims("user-1", None),
    );
    Mock::given(method("POST"))
        .and(path("/api/auth/oauth2/token"))
        .and(body_string_contains("grant_type=refresh_token"))
        .respond_with(ResponseTemplate::new(200).set_body_json(idp.tokens(
            "a2",
            Some("r2"),
            Some(id_token),
            3600,
        )))
        .mount(&idp.server)
        .await;
    assert_eq!(client.access_token(true).await.unwrap(), "a2");
    assert_eq!(idp.requests_to("/api/auth/jwks").await.len(), 2);
}

#[tokio::test]
async fn discovery_is_checked() {
    let idp = Idp::start().await;
    // configured with the issuer itself (not just the origin) works too
    let exact = Client::new(
        Config::new(&idp.issuer, CLIENT_ID).unwrap(),
        Arc::new(MemoryStore::new()),
    )
    .unwrap();
    assert_eq!(exact.discovery().await.unwrap().issuer, idp.issuer);

    let bad = |patch: serde_json::Value| async move {
        let server = wiremock::MockServer::start().await;
        let mut doc = Idp::discovery_doc(&server.uri(), &format!("{}/api/auth", server.uri()));
        doc.as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        Mock::given(method("GET"))
            .and(path("/.well-known/openid-configuration"))
            .respond_with(ResponseTemplate::new(200).set_body_json(doc))
            .mount(&server)
            .await;
        let client = Client::new(
            Config::new(&server.uri(), CLIENT_ID).unwrap(),
            Arc::new(MemoryStore::new()),
        )
        .unwrap();
        client.discovery().await.unwrap_err().code()
    };
    assert_eq!(
        bad(json!({ "issuer": "https://evil.example/api/auth" })).await,
        "discovery"
    );
    assert_eq!(
        bad(json!({ "code_challenge_methods_supported": ["plain"] })).await,
        "discovery"
    );
    assert_eq!(
        bad(json!({ "token_endpoint": "http://evil.example/token" })).await,
        "discovery"
    );
    assert_eq!(
        bad(json!({ "token_endpoint_auth_methods_supported": ["client_secret_basic"] })).await,
        "discovery"
    );
}

#[test]
fn the_provider_nonce_is_hashed_for_the_provider_and_kept_raw_for_remy_id() {
    let nonce = ProviderNonce::generate().unwrap();
    let hash = nonce.hash();
    assert_eq!(hash.len(), 64);
    assert!(
        hash.chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
    );
    assert_ne!(hash, ProviderNonce::generate().unwrap().hash());
    assert!(!format!("{nonce:?}").contains(&hash));
}

#[tokio::test]
async fn native_apple_sign_in_trades_the_code_for_remy_id_tokens_as_a_public_client() {
    let idp = Idp::start_offering_token_exchange().await;
    idp.mount_token_exchange("user-apple", "rt-native").await;
    idp.mount_userinfo("user-apple").await;
    let (client, store) = idp.memory_client();
    assert!(client.offers_token_exchange().await.unwrap());
    let nonce = ProviderNonce::generate().unwrap();
    let user = client
        .sign_in_with_provider(
            ProviderCredential::Apple {
                authorization_code: "apple-code".into(),
                name: Some(" Ada Lovelace ".into()),
            },
            &nonce,
        )
        .await
        .unwrap();
    assert_eq!(user.sub, "user-apple");
    assert!(!user.is_new);
    assert_eq!(stored_refresh(&store).as_deref(), Some("rt-native"));
    assert_eq!(client.access_token(false).await.unwrap(), "access-native");

    let requests = idp.token_requests().await;
    let form = requests.last().unwrap();
    assert_eq!(field(form, "grant_type"), Some(TOKEN_EXCHANGE_GRANT));
    assert_eq!(field(form, "client_id"), Some(CLIENT_ID));
    assert_eq!(field(form, "subject_token"), Some("apple-code"));
    assert_eq!(
        field(form, "subject_token_type"),
        Some(APPLE_CODE_TOKEN_TYPE)
    );
    assert_eq!(field(form, "name"), Some("Ada Lovelace"));
    assert_eq!(
        field(form, "scope"),
        Some("openid profile email offline_access")
    );
    // The raw nonce goes to Remy ID (the provider only ever saw its hash); no secret is sent.
    let raw = field(form, "nonce").unwrap();
    assert_ne!(raw, nonce.hash());
    assert_eq!(
        Sha256::digest(raw.as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>(),
        nonce.hash()
    );
    assert_eq!(field(form, "client_secret"), None);
}

#[tokio::test]
async fn native_sign_in_says_when_it_created_the_remy_id() {
    let idp = Idp::start_offering_token_exchange().await;
    idp.mount_token_exchange_as("user-new", "rt-new", true)
        .await;
    idp.mount_userinfo("user-new").await;
    let (client, _) = idp.memory_client();
    let user = client
        .sign_in_with_provider(
            ProviderCredential::Google {
                id_token: "google-id-token".into(),
            },
            &ProviderNonce::generate().unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(user.sub, "user-new");
    assert!(user.is_new);
    // Only the returned user: the session's user is the person, not this sign-in.
    assert!(!client.current_user().await.unwrap().unwrap().is_new);
    // Serialized for the page as camelCase `isNew`.
    assert_eq!(serde_json::to_value(&user).unwrap()["isNew"], json!(true));
}

#[tokio::test]
async fn native_sign_in_is_unsupported_until_remy_id_offers_the_grant() {
    let idp = Idp::start().await;
    let (client, _) = idp.memory_client();
    assert!(!client.offers_token_exchange().await.unwrap());
    let err = client
        .sign_in_with_provider(
            ProviderCredential::Google {
                id_token: "x".into(),
            },
            &ProviderNonce::generate().unwrap(),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code(), "unsupported");
    assert!(idp.token_requests().await.is_empty());
}

#[tokio::test]
async fn a_refused_token_exchange_is_a_typed_token_error_and_stores_nothing() {
    let idp = Idp::start_offering_token_exchange().await;
    Mock::given(method("POST"))
        .and(path("/api/auth/oauth2/token"))
        .respond_with(ResponseTemplate::new(400).set_body_json(
            json!({ "error": "invalid_grant", "error_description": "nonce mismatch" }),
        ))
        .mount(&idp.server)
        .await;
    let (client, store) = idp.memory_client();
    let err = client
        .sign_in_with_provider(
            ProviderCredential::Apple {
                authorization_code: "apple-code".into(),
                name: None,
            },
            &ProviderNonce::generate().unwrap(),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code(), "token");
    assert!(store.load().unwrap().is_none());
    assert!(client.current_user().await.unwrap().is_none());
}

#[tokio::test]
async fn idp_hint_names_the_provider_on_the_authorize_url() {
    let idp = Idp::start().await;
    let (client, _) = idp.memory_client();
    let request = client
        .authorization_request(
            REDIRECT,
            &AuthorizeOptions {
                idp_hint: Some(Provider::Apple),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(query(request.url(), "idp_hint").as_deref(), Some("apple"));
    let plain = client
        .authorization_request(REDIRECT, &Default::default())
        .await
        .unwrap();
    assert_eq!(query(plain.url(), "idp_hint"), None);
}

#[tokio::test]
async fn the_resource_goes_on_the_authorize_url_the_code_exchange_and_every_refresh() {
    let idp = Idp::start().await;
    let config = Config::new(&idp.server.uri(), CLIENT_ID)
        .unwrap()
        .with_resource("api://example");
    let store = Arc::new(MemoryStore::new());
    let client = Client::new(config, store.clone()).unwrap();
    let request = client
        .authorization_request(REDIRECT, &Default::default())
        .await
        .unwrap();
    assert_eq!(
        query(request.url(), "resource").as_deref(),
        Some("api://example")
    );
    idp.mount_code_exchange(&request, "user-1", "refresh-1", 3600)
        .await;
    idp.mount_userinfo("user-1").await;
    client
        .complete_authorization(&request, &idp.callback(&request, "code-1"))
        .await
        .unwrap();
    Mock::given(method("POST"))
        .and(path("/api/auth/oauth2/token"))
        .and(body_string_contains("grant_type=refresh_token"))
        .respond_with(ResponseTemplate::new(200).set_body_json(idp.tokens(
            "access-2",
            Some("refresh-2"),
            Some(idp.id_token(&idp.claims("user-1", None))),
            3600,
        )))
        .mount(&idp.server)
        .await;
    client.access_token(true).await.unwrap();
    let forms = idp.token_requests().await;
    assert_eq!(forms.len(), 2);
    for form in &forms {
        assert_eq!(field(form, "resource"), Some("api://example"));
    }
}

#[tokio::test]
async fn without_a_resource_none_is_sent() {
    let idp = Idp::start().await;
    let store = Arc::new(MemoryStore::new());
    idp.signed_in(store, "refresh-1", 3600).await;
    for form in idp.token_requests().await {
        assert_eq!(field(&form, "resource"), None);
    }
}
