//! The plugin on Tauri's mock runtime against a fake Remy ID: the deep-link flow (through the
//! deep-link plugin's own event), the loopback flow (a real HTTP request to the listener),
//! cancel / supersede / timeout, `auto`, the sign-in sheet, and provider buttons (native Apple with
//! the token exchange, or Remy ID's page with `idp_hint`).

#[path = "../../remy-id-client/tests/common/mod.rs"]
mod common;

use std::sync::Arc;
use std::time::Duration;

use common::*;
use remy_id_client::{MemoryStore, Provider, ProviderCredential, TokenStore, Url};
use sha2::{Digest, Sha256};
use tauri::test::{MockRuntime, mock_builder, mock_context, noop_assets};
use tauri::{App, Emitter};
use tauri_plugin_remy_id::{
    AuthSession, BoxFuture, Builder, NativeProviders, RemyIdExt, SignInOptions, Via,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc;
use wiremock::matchers::{body_string_contains, method, path};
use wiremock::{Mock, ResponseTemplate};

const IDENTIFIER: &str = "net.ubuntusoftware.remyid.example";

struct Harness {
    app: App<MockRuntime>,
    store: Arc<MemoryStore>,
    opened: mpsc::UnboundedReceiver<Url>,
}

fn harness(idp: &Idp, configure: impl FnOnce(Builder) -> Builder) -> Harness {
    let store = Arc::new(MemoryStore::new());
    let (tx, opened) = mpsc::unbounded_channel();
    let plugin = configure(
        Builder::new()
            .issuer(idp.server.uri())
            .client_id(CLIENT_ID)
            .token_store(store.clone())
            .open_url_with(move |url| tx.send(url.clone()).map_err(|e| e.to_string())),
    )
    .build();
    let mut context = mock_context(noop_assets());
    context.config_mut().identifier = IDENTIFIER.into();
    let app = mock_builder()
        .plugin(tauri_plugin_deep_link::init())
        .plugin(plugin)
        .build(context)
        .unwrap();
    Harness { app, store, opened }
}

fn via(via: Via) -> SignInOptions {
    SignInOptions {
        via: Some(via),
        ..SignInOptions::default()
    }
}

/// What the OS does with a deep link: the deep-link plugin's event.
fn os_opens(app: &App<MockRuntime>, url: &str) {
    app.emit("deep-link://new-url", vec![Url::parse(url).unwrap()])
        .unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn deep_link_sign_in_takes_only_its_own_callback() {
    let idp = Idp::start().await;
    let mut h = harness(&idp, |b| b);
    let remy = h.app.remy_id();
    let task = tokio::spawn({
        let r = remy.clone();
        async move { r.sign_in(via(Via::DeepLink)).await }
    });
    let authorize = h.opened.recv().await.unwrap();
    assert_eq!(query(&authorize, "redirect_uri").as_deref(), Some(REDIRECT));
    idp.mount_code_exchange_for(&authorize, "user-1", "refresh-1", 3600)
        .await;
    idp.mount_userinfo("user-1").await;
    let state = query(&authorize, "state").unwrap();

    // Another app firing our scheme with a forged state, and an unrelated link: ignored, and the
    // sign-in keeps waiting.
    os_opens(&h.app, idp.callback_to(REDIRECT, "forged", "evil").as_str());
    os_opens(
        &h.app,
        &format!("{IDENTIFIER}:/somewhere-else?state={state}"),
    );
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(!task.is_finished());

    os_opens(&h.app, idp.callback_to(REDIRECT, &state, "code-1").as_str());
    let user = task.await.unwrap().unwrap();
    assert_eq!(user.sub, "user-1");
    assert_eq!(user.email.as_deref(), Some("admin@remy-id.test"));
    let forms = idp.token_requests().await;
    assert_eq!(forms.len(), 1, "the forged code was never exchanged");
    assert_eq!(field(&forms[0], "code"), Some("code-1"));
    assert_eq!(stored_refresh(&h.store).as_deref(), Some("refresh-1"));
    assert_eq!(remy.access_token(false).await.unwrap(), "access-1");
    assert_eq!(remy.current_user().await.unwrap(), Some(user));
}

#[tokio::test(flavor = "multi_thread")]
async fn loopback_sign_in_then_sign_out() {
    let idp = Idp::start().await;
    let mut h = harness(&idp, |b| b.via(Via::Loopback));
    let remy = h.app.remy_id();
    let task = tokio::spawn({
        let r = remy.clone();
        async move { r.sign_in(SignInOptions::default()).await }
    });
    let authorize = h.opened.recv().await.unwrap();
    let redirect = query(&authorize, "redirect_uri").unwrap();
    let redirect_url = Url::parse(&redirect).unwrap();
    assert_eq!(redirect_url.host_str(), Some("127.0.0.1"));
    assert_eq!(redirect_url.path(), "/callback");
    assert!(redirect_url.port().is_some(), "a fresh port per sign-in");
    idp.mount_code_exchange_for(&authorize, "user-1", "refresh-1", 3600)
        .await;
    idp.mount_userinfo("user-1").await;

    // the browser follows Remy ID's redirect to the listener
    let callback = idp.callback_to(&redirect, &query(&authorize, "state").unwrap(), "code-1");
    let page = browser_get(&callback).await;
    assert!(page.starts_with("HTTP/1.1 200"), "{page}");
    assert!(page.contains("You can close this tab"));

    let user = task.await.unwrap().unwrap();
    assert_eq!(user.sub, "user-1");
    let form = &idp.token_requests().await[0];
    assert_eq!(field(form, "redirect_uri"), Some(redirect.as_str()));

    Mock::given(method("POST"))
        .and(path("/api/auth/oauth2/revoke"))
        .respond_with(ResponseTemplate::new(200))
        .expect(1)
        .mount(&idp.server)
        .await;
    assert!(remy.sign_out().await.unwrap().revoked);
    assert_eq!(h.store.load().unwrap(), None);
    let err = remy.access_token(false).await.unwrap_err();
    assert_eq!(err.code(), "signed_out");
    assert_eq!(
        serde_json::to_value(&err).unwrap()["code"],
        serde_json::json!("signed_out")
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_newer_sign_in_cancels_the_waiting_one_and_cancel_ends_it() {
    let idp = Idp::start().await;
    let mut h = harness(&idp, |b| b.via(Via::DeepLink));
    let remy = h.app.remy_id();
    let spawn = |r: tauri_plugin_remy_id::RemyId<MockRuntime>| {
        tokio::spawn(async move { r.sign_in(SignInOptions::default()).await })
    };
    let first = spawn(remy.clone());
    h.opened.recv().await.unwrap();
    let second = spawn(remy.clone());
    h.opened.recv().await.unwrap();
    assert_eq!(first.await.unwrap().unwrap_err().code(), "cancelled");
    assert!(remy.cancel_sign_in());
    assert_eq!(second.await.unwrap().unwrap_err().code(), "cancelled");
    assert!(!remy.cancel_sign_in());
    assert!(idp.token_requests().await.is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_nobody_finishes_times_out() {
    let idp = Idp::start().await;
    let h = harness(&idp, |b| {
        b.via(Via::DeepLink).sign_in_timeout(Duration::from_secs(1))
    });
    let err = h
        .app
        .remy_id()
        .sign_in(SignInOptions::default())
        .await
        .unwrap_err();
    assert_eq!(err.code(), "cancelled");
    assert!(err.to_string().contains("timed out"), "{err}");
}

#[tokio::test(flavor = "multi_thread")]
async fn auto_uses_loopback_when_deep_links_cannot_reach_the_app() {
    // A test binary is not an installed app bundle: the OS would not hand it a deep link.
    let idp = Idp::start().await;
    let mut h = harness(&idp, |b| b);
    let remy = h.app.remy_id();
    let task = tokio::spawn({
        let r = remy.clone();
        async move { r.sign_in(SignInOptions::default()).await }
    });
    let authorize = h.opened.recv().await.unwrap();
    let redirect = query(&authorize, "redirect_uri").unwrap();
    assert!(redirect.starts_with("http://127.0.0.1:"), "{redirect}");
    remy.cancel_sign_in();
    assert_eq!(task.await.unwrap().unwrap_err().code(), "cancelled");
}

#[tokio::test(flavor = "multi_thread")]
async fn on_desktop_the_sheet_needs_an_auth_session() {
    let idp = Idp::start().await;
    let h = harness(&idp, |b| b);
    let err = h.app.remy_id().sign_in(via(Via::Sheet)).await.unwrap_err();
    assert_eq!(err.code(), "unsupported");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_provider_button_opens_remy_ids_page_with_idp_hint_where_nothing_is_native() {
    let idp = Idp::start_offering_token_exchange().await;
    let mut h = harness(&idp, |b| b);
    let remy = h.app.remy_id();
    let task = tokio::spawn({
        let remy = remy.clone();
        async move {
            remy.sign_in(SignInOptions {
                via: Some(Via::Loopback),
                provider: Some(Provider::Google),
                ..SignInOptions::default()
            })
            .await
        }
    });
    let authorize = h.opened.recv().await.unwrap();
    assert_eq!(query(&authorize, "idp_hint").as_deref(), Some("google"));
    remy.cancel_sign_in();
    assert_eq!(task.await.unwrap().unwrap_err().code(), "cancelled");
    assert!(idp.token_requests().await.is_empty());
}

/// A stand-in for ASWebAuthenticationSession / the Auth Tab: "shows" the URL (remembering it and
/// whether it was ephemeral) and returns Remy ID's redirect.
#[derive(Clone)]
struct FakeSheet {
    issuer: String,
    seen: Arc<std::sync::Mutex<Vec<(Url, bool)>>>,
}

impl FakeSheet {
    fn new(idp: &Idp) -> Self {
        Self {
            issuer: idp.issuer.clone(),
            seen: Arc::default(),
        }
    }

    fn last(&self) -> (Url, bool) {
        self.seen.lock().unwrap().last().cloned().unwrap()
    }
}

impl AuthSession for FakeSheet {
    fn authenticate(
        &self,
        authorize_url: Url,
        redirect_uri: String,
        ephemeral: bool,
    ) -> BoxFuture<'static, tauri_plugin_remy_id::Result<Url>> {
        let issuer = self.issuer.clone();
        self.seen
            .lock()
            .unwrap()
            .push((authorize_url.clone(), ephemeral));
        Box::pin(async move {
            let state = query(&authorize_url, "state").unwrap();
            let mut url = Url::parse(&redirect_uri).unwrap();
            url.query_pairs_mut()
                .append_pair("code", "sheet-code")
                .append_pair("state", &state)
                .append_pair("iss", &issuer);
            Ok(url)
        })
    }
}

/// Remy ID's answer to the code exchange, with the nonce of the request the sheet showed last.
async fn mount_sheet_exchange(idp: &Idp, sheet: &FakeSheet, sub: &'static str) {
    let (issuer, signing_key, sheet) = (idp.issuer.clone(), key(7), sheet.clone());
    Mock::given(method("POST"))
        .and(path("/api/auth/oauth2/token"))
        .and(body_string_contains("grant_type=authorization_code"))
        .respond_with(move |_: &wiremock::Request| {
            let (shown, _) = sheet.last();
            let claims = serde_json::json!({
                "iss": issuer, "sub": sub, "aud": CLIENT_ID, "exp": now() + 3600,
                "iat": now(), "nonce": query(&shown, "nonce").unwrap(),
            });
            let id_token = sign(
                &signing_key,
                serde_json::json!({ "alg": "EdDSA", "kid": "k1" }),
                &claims,
            );
            ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "access_token": "sheet-access", "token_type": "Bearer", "expires_in": 3600,
                "refresh_token": "sheet-refresh", "id_token": id_token,
            }))
        })
        .mount(&idp.server)
        .await;
    idp.mount_userinfo(sub).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_sign_in_sheet_runs_the_same_flow_and_goes_ephemeral_for_another_account() {
    let idp = Idp::start().await;
    let sheet = FakeSheet::new(&idp);
    let h = harness(&idp, |b| b.auth_session(Arc::new(sheet.clone())));
    let remy = h.app.remy_id();
    mount_sheet_exchange(&idp, &sheet, "user-1").await;

    let user = remy.sign_in(via(Via::Sheet)).await.unwrap();
    assert_eq!(user.sub, "user-1");
    let form = &idp.token_requests().await[0];
    assert_eq!(field(form, "code"), Some("sheet-code"));
    assert_eq!(field(form, "redirect_uri"), Some(REDIRECT));
    assert_eq!(stored_refresh(&h.store).as_deref(), Some("sheet-refresh"));
    let (shown, ephemeral) = sheet.last();
    assert!(!ephemeral, "the default sheet shares the browser's cookies");
    assert_eq!(query(&shown, "idp_hint"), None);

    // "Use another account": a fresh sign-in, without the browser's cookies.
    remy.sign_in(SignInOptions {
        via: Some(Via::Sheet),
        prompt: Some("login".into()),
        ..SignInOptions::default()
    })
    .await
    .unwrap();
    let (shown, ephemeral) = sheet.last();
    assert!(ephemeral);
    assert_eq!(query(&shown, "prompt").as_deref(), Some("login"));
}

/// A stand-in for Sign in with Apple on iPhone: offers Apple only and remembers the nonce hash.
#[derive(Clone, Default)]
struct FakeApple {
    hashes: Arc<std::sync::Mutex<Vec<String>>>,
}

impl NativeProviders for FakeApple {
    fn offers(&self, provider: Provider) -> bool {
        provider == Provider::Apple
    }

    fn sign_in(
        &self,
        provider: Provider,
        nonce_hash: String,
    ) -> BoxFuture<'static, tauri_plugin_remy_id::Result<ProviderCredential>> {
        assert_eq!(provider, Provider::Apple);
        self.hashes.lock().unwrap().push(nonce_hash);
        Box::pin(async move {
            Ok(ProviderCredential::Apple {
                authorization_code: "apple-code".into(),
                name: Some("Ada Lovelace".into()),
            })
        })
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn native_apple_runs_apples_sheet_then_remy_ids_token_exchange() {
    let idp = Idp::start_offering_token_exchange().await;
    let (apple, sheet) = (FakeApple::default(), FakeSheet::new(&idp));
    let h = harness(&idp, |b| {
        b.native_providers(Arc::new(apple.clone()))
            .auth_session(Arc::new(sheet.clone()))
    });
    let remy = h.app.remy_id();
    idp.mount_token_exchange("user-apple", "rt-apple").await;
    idp.mount_userinfo("user-apple").await;

    let user = remy
        .sign_in(SignInOptions {
            provider: Some(Provider::Apple),
            ..SignInOptions::default()
        })
        .await
        .unwrap();
    assert_eq!(user.sub, "user-apple");
    assert!(
        sheet.seen.lock().unwrap().is_empty(),
        "no sheet for native Apple"
    );
    assert_eq!(stored_refresh(&h.store).as_deref(), Some("rt-apple"));
    assert_eq!(remy.access_token(false).await.unwrap(), "access-native");

    // Apple got only the hash; Remy ID got the raw nonce it hashes to.
    let hash = apple.hashes.lock().unwrap()[0].clone();
    let form = idp.token_requests().await.pop().unwrap();
    assert_eq!(field(&form, "subject_token"), Some("apple-code"));
    assert_eq!(field(&form, "name"), Some("Ada Lovelace"));
    let raw = field(&form, "nonce").unwrap();
    let rehashed: String = Sha256::digest(raw.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    assert_eq!(rehashed, hash);

    // Google is not native here: the sheet opens Remy ID's page for it.
    mount_sheet_exchange(&idp, &sheet, "user-apple").await;
    remy.sign_in(SignInOptions {
        via: Some(Via::Sheet),
        provider: Some(Provider::Google),
        ..SignInOptions::default()
    })
    .await
    .unwrap();
    assert_eq!(
        query(&sheet.last().0, "idp_hint").as_deref(),
        Some("google")
    );
    assert_eq!(apple.hashes.lock().unwrap().len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn without_the_grant_native_apple_falls_back_to_remy_ids_page() {
    let idp = Idp::start().await;
    let (apple, sheet) = (FakeApple::default(), FakeSheet::new(&idp));
    let h = harness(&idp, |b| {
        b.native_providers(Arc::new(apple.clone()))
            .auth_session(Arc::new(sheet.clone()))
            .via(Via::Sheet)
    });
    mount_sheet_exchange(&idp, &sheet, "user-1").await;
    let user = h
        .app
        .remy_id()
        .sign_in(SignInOptions {
            provider: Some(Provider::Apple),
            ..SignInOptions::default()
        })
        .await
        .unwrap();
    assert_eq!(user.sub, "user-1");
    assert!(apple.hashes.lock().unwrap().is_empty());
    assert_eq!(query(&sheet.last().0, "idp_hint").as_deref(), Some("apple"));
}

async fn browser_get(url: &Url) -> String {
    let mut s = tokio::net::TcpStream::connect((url.host_str().unwrap(), url.port().unwrap()))
        .await
        .unwrap();
    let target = format!("{}?{}", url.path(), url.query().unwrap_or_default());
    s.write_all(format!("GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").as_bytes())
        .await
        .unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).await.unwrap();
    out
}
