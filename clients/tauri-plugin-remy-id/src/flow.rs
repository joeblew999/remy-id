//! The plugin's state: the Remy ID client plus the sign-in flow around it (which redirect, opening
//! the system browser, waiting for the deep link or the loopback request).

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use remy_id_client::{
    AuthorizeOptions, Client, Error as CoreError, Provider, ProviderNonce, SignOutOutcome, Url,
    User, same_endpoint,
};
use serde::Deserialize;
use tauri::{AppHandle, Manager, Runtime};
use tokio::sync::oneshot;

use crate::config::{Settings, Via};
use crate::error::Result;
use crate::loopback::{Loopback, done_page};
use crate::mobile::{AuthSession, NativeProviders};

/// How the authorization URL is opened. Default: the system browser
/// (`tauri_plugin_opener::open_url`).
pub type OpenUrl = Arc<dyn Fn(&Url) -> std::result::Result<(), String> + Send + Sync>;

/// Options for one sign-in (`signIn(options)` on the page).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SignInOptions {
    /// Overrides the configured [`Via`] for this sign-in.
    pub via: Option<Via>,
    /// OIDC `prompt` (`"login"` asks for a fresh sign-in even with a browser session).
    pub prompt: Option<String>,
    /// Prefills the email address on Remy ID's sign-in page.
    pub login_hint: Option<String>,
    /// The person pressed this provider's button. Where the provider signs in natively (Apple on
    /// iPhone with `nativeApple`) that runs, then Remy ID's token exchange; everywhere else Remy
    /// ID's page opens with `idp_hint` for it.
    pub provider: Option<Provider>,
}

/// Remy ID for this app. Cheap to clone. From Rust: `app.remy_id()` ([`crate::RemyIdExt`]).
pub struct RemyId<R: Runtime>(Arc<Inner<R>>);

impl<R: Runtime> Clone for RemyId<R> {
    fn clone(&self) -> Self {
        Self(self.0.clone())
    }
}

pub(crate) struct Inner<R: Runtime> {
    pub(crate) app: AppHandle<R>,
    pub(crate) client: Client,
    pub(crate) settings: Settings,
    pub(crate) open_url: OpenUrl,
    pub(crate) auth_session: Option<Arc<dyn AuthSession>>,
    pub(crate) native_providers: Option<Arc<dyn NativeProviders>>,
    pending: Mutex<Option<Pending>>,
    next_id: AtomicU64,
    listening: OnceLock<()>,
}

/// The sign-in waiting for its redirect.
struct Pending {
    id: u64,
    redirect: Url,
    state: String,
    tx: oneshot::Sender<Result<Url, CoreError>>,
}

impl<R: Runtime> RemyId<R> {
    pub(crate) fn new(
        app: AppHandle<R>,
        client: Client,
        settings: Settings,
        open_url: OpenUrl,
        auth_session: Option<Arc<dyn AuthSession>>,
        native_providers: Option<Arc<dyn NativeProviders>>,
    ) -> Self {
        Self(Arc::new(Inner {
            app,
            client,
            settings,
            open_url,
            auth_session,
            native_providers,
            pending: Mutex::new(None),
            next_id: AtomicU64::new(1),
            listening: OnceLock::new(),
        }))
    }

    /// The protocol client (refresh, userinfo, discovery) for the app's own Rust code.
    pub fn client(&self) -> &Client {
        &self.0.client
    }

    /// The resolved settings (issuer, client id, redirect URIs).
    pub fn settings(&self) -> &Settings {
        &self.0.settings
    }

    /// Signs the person in and returns who they are. A sign-in already waiting is cancelled.
    pub async fn sign_in(&self, options: SignInOptions) -> Result<User> {
        if let Some(provider) = options.provider
            && let Some(native) = self.native_for(provider).await?
        {
            log::info!(
                "remy-id: signing in with the native {} sheet",
                provider.as_str()
            );
            self.cancel_sign_in();
            let nonce = ProviderNonce::generate()?;
            let credential = native.sign_in(provider, nonce.hash()).await?;
            return Ok(self
                .0
                .client
                .sign_in_with_provider(credential, &nonce)
                .await?);
        }
        let authorize = AuthorizeOptions {
            prompt: options.prompt,
            login_hint: options.login_hint,
            idp_hint: options.provider,
        };
        let via = self.choose(options.via.unwrap_or(self.0.settings.via));
        log::info!("remy-id: signing in via {via:?}");
        match via {
            Via::DeepLink => self.sign_in_deep_link(&authorize).await,
            Via::Loopback => self.sign_in_loopback(&authorize).await,
            Via::Sheet | Via::Auto => self.sign_in_sheet(&authorize).await,
        }
    }

    /// Cancels the sign-in waiting for its redirect; it fails with `cancelled`. False when none
    /// was waiting.
    pub fn cancel_sign_in(&self) -> bool {
        let pending = self.0.pending.lock().ok().and_then(|mut p| p.take());
        match pending {
            Some(p) => {
                let _ =
                    p.tx.send(Err(CoreError::Cancelled("cancelled by the app".into())));
                true
            }
            None => false,
        }
    }

    /// The signed-in person, or `None`; restores the session from the keychain after a restart.
    pub async fn current_user(&self) -> Result<Option<User>> {
        Ok(self.0.client.current_user().await?)
    }

    /// A valid access token, refreshed when needed; `signed_out` when there is no session.
    pub async fn access_token(&self, force_refresh: bool) -> Result<String> {
        Ok(self.0.client.access_token(force_refresh).await?)
    }

    /// Revokes the refresh token, deletes it from the keychain and forgets the session.
    pub async fn sign_out(&self) -> Result<SignOutOutcome> {
        self.cancel_sign_in();
        Ok(self.0.client.sign_out().await?)
    }

    /// The native sign-in for `provider`, when this device offers one and Remy ID has the
    /// token-exchange grant it needs. Without the grant it falls back to Remy ID's page (which
    /// also offers Apple), with a warning: the app keeps working while Remy ID catches up.
    async fn native_for(&self, provider: Provider) -> Result<Option<Arc<dyn NativeProviders>>> {
        let Some(native) = self
            .0
            .native_providers
            .clone()
            .filter(|n| n.offers(provider))
        else {
            return Ok(None);
        };
        if self.0.client.offers_token_exchange().await? {
            Ok(Some(native))
        } else {
            log::warn!(
                "remy-id: Remy ID does not offer the token-exchange grant; {} signs in on Remy ID's page",
                provider.as_str()
            );
            Ok(None)
        }
    }

    // --- the flows ---------------------------------------------------------------------------

    async fn sign_in_deep_link(&self, authorize: &AuthorizeOptions) -> Result<User> {
        self.listen_for_deep_links()?;
        let request = self
            .0
            .client
            .authorization_request(&self.0.settings.redirect_uri, authorize)
            .await?;
        let (id, rx) = self.expect_callback(&request)?;
        self.open(request.url())?;
        let callback = self.wait(id, rx).await?;
        self.focus();
        Ok(self
            .0
            .client
            .complete_authorization(&request, &callback)
            .await?)
    }

    async fn sign_in_loopback(&self, authorize: &AuthorizeOptions) -> Result<User> {
        let loopback = Loopback::bind(&self.0.settings.loopback).await?;
        let request = self
            .0
            .client
            .authorization_request(&loopback.redirect_uri(), authorize)
            .await?;
        let (id, rx) = self.expect_callback(&request)?;
        self.open(request.url())?;
        let page = done_page(&self.app_name());
        let expected_state = request.state().to_string();
        let callback = tokio::select! {
            served = loopback.accept(page, expected_state) => {
                self.clear_pending(id);
                served?
            }
            other = self.wait(id, rx) => other?,
        };
        self.focus();
        Ok(self
            .0
            .client
            .complete_authorization(&request, &callback)
            .await?)
    }

    async fn sign_in_sheet(&self, authorize: &AuthorizeOptions) -> Result<User> {
        let Some(session) = self.0.auth_session.clone() else {
            return Err(CoreError::Unsupported(
                "the sign-in sheet is the phone's (iOS, Android); on desktop use via: \"deepLink\" or \"loopback\", or give the Builder an AuthSession".into(),
            )
            .into());
        };
        let request = self
            .0
            .client
            .authorization_request(&self.0.settings.redirect_uri, authorize)
            .await?;
        let (id, rx) = self.expect_callback(&request)?;
        // "Use another account" (prompt=login) also leaves the browser's cookies out.
        let sheet = session.authenticate(
            request.url().clone(),
            request.redirect_uri().to_string(),
            authorize.prompt.as_deref() == Some("login"),
        );
        let callback = tokio::select! {
            res = sheet => {
                self.clear_pending(id);
                res?
            }
            other = self.wait(id, rx) => other?,
        };
        Ok(self
            .0
            .client
            .complete_authorization(&request, &callback)
            .await?)
    }

    /// `Auto` → what this platform and build can do.
    fn choose(&self, via: Via) -> Via {
        if via != Via::Auto {
            return via;
        }
        if cfg!(any(target_os = "ios", target_os = "android")) {
            Via::Sheet
        } else if self.deep_link_reaches_app() {
            Via::DeepLink
        } else {
            Via::Loopback
        }
    }

    /// Whether the OS will hand this app its redirect: the deep-link plugin is registered, and
    /// macOS: the app runs from a bundle (`tauri dev` gets no deep links); Windows/Linux: the
    /// scheme is registered (an installed app).
    fn deep_link_reaches_app(&self) -> bool {
        if self
            .0
            .app
            .try_state::<tauri_plugin_deep_link::DeepLink<R>>()
            .is_none()
        {
            return false;
        }
        #[cfg(target_os = "macos")]
        {
            std::env::current_exe()
                .is_ok_and(|exe| exe.to_string_lossy().contains(".app/Contents/MacOS/"))
        }
        #[cfg(any(windows, target_os = "linux"))]
        {
            use tauri_plugin_deep_link::DeepLinkExt;
            let scheme = self
                .0
                .settings
                .redirect_uri
                .split(':')
                .next()
                .unwrap_or_default();
            self.0
                .app
                .deep_link()
                .is_registered(scheme)
                .unwrap_or(false)
        }
        #[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
        {
            false
        }
    }

    /// Routes deep links to the waiting sign-in (once per app run).
    fn listen_for_deep_links(&self) -> Result<()> {
        if self.0.listening.get().is_some() {
            return Ok(());
        }
        let Some(deep_link) = self
            .0
            .app
            .try_state::<tauri_plugin_deep_link::DeepLink<R>>()
        else {
            return Err(CoreError::Config(
                "register tauri_plugin_deep_link::init() (and its scheme in tauri.conf.json) to sign in via deepLink, or use via: \"loopback\"".into(),
            )
            .into());
        };
        let me = self.clone();
        deep_link.on_open_url(move |event| {
            for url in event.urls() {
                me.deliver(url);
            }
        });
        let _ = self.0.listening.set(());
        Ok(())
    }

    fn expect_callback(
        &self,
        request: &remy_id_client::AuthorizationRequest,
    ) -> Result<(u64, oneshot::Receiver<Result<Url, CoreError>>)> {
        let redirect = Url::parse(request.redirect_uri())
            .map_err(|e| CoreError::Config(format!("redirect URI: {e}")))?;
        let id = self.0.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        let previous = self.0.pending.lock().ok().and_then(|mut p| {
            p.replace(Pending {
                id,
                redirect,
                state: request.state().to_string(),
                tx,
            })
        });
        if let Some(previous) = previous {
            let _ = previous
                .tx
                .send(Err(CoreError::Cancelled("a newer sign-in started".into())));
        }
        Ok((id, rx))
    }

    /// A URL the OS handed the app. Only the waiting sign-in's redirect with its own `state` is
    /// taken; anything else (another link, a stale or forged callback) is left alone, so a stray
    /// link cannot end a sign-in.
    pub(crate) fn deliver(&self, url: Url) {
        let Ok(mut pending) = self.0.pending.lock() else {
            return;
        };
        let ours = pending.as_ref().is_some_and(|p| {
            same_endpoint(&p.redirect, &url)
                && url
                    .query_pairs()
                    .any(|(k, v)| k == "state" && v == p.state.as_str())
        });
        if !ours {
            if pending
                .as_ref()
                .is_some_and(|p| same_endpoint(&p.redirect, &url))
            {
                log::warn!("remy-id: ignored a callback with another state");
            }
            return;
        }
        if let Some(p) = pending.take() {
            let _ = p.tx.send(Ok(url));
        }
    }

    async fn wait(&self, id: u64, rx: oneshot::Receiver<Result<Url, CoreError>>) -> Result<Url> {
        match tokio::time::timeout(self.0.settings.sign_in_timeout, rx).await {
            Ok(Ok(result)) => Ok(result?),
            Ok(Err(_closed)) => Err(CoreError::Cancelled("the sign-in was dropped".into()).into()),
            Err(_elapsed) => {
                self.clear_pending(id);
                Err(CoreError::Cancelled("timed out waiting for the redirect".into()).into())
            }
        }
    }

    fn clear_pending(&self, id: u64) {
        if let Ok(mut pending) = self.0.pending.lock()
            && pending.as_ref().is_some_and(|p| p.id == id)
        {
            pending.take();
        }
    }

    fn open(&self, url: &Url) -> Result<()> {
        (self.0.open_url)(url).map_err(|e| CoreError::Browser(e).into())
    }

    /// Brings the app back in front of the browser.
    fn focus(&self) {
        #[cfg(desktop)]
        if let Some(window) = self.0.app.webview_windows().into_values().next() {
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }

    fn app_name(&self) -> String {
        self.0
            .app
            .config()
            .product_name
            .clone()
            .unwrap_or_else(|| "the app".into())
    }
}

/// The default [`OpenUrl`]: the system browser, never a webview.
pub(crate) fn system_browser() -> OpenUrl {
    Arc::new(|url: &Url| {
        tauri_plugin_opener::open_url(url.as_str(), None::<&str>).map_err(|e| e.to_string())
    })
}
