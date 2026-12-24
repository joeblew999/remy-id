//! # tauri-plugin-remy-id
//!
//! Sign in with Remy ID from a Tauri app (plans/apps-on-remy-id.md). The app supplies only its own
//! ids (issuer, client id, bundle identifier); everything else is here:
//!
//! - **Desktop**: the system browser (never a webview: Google refuses embedded webviews, and a
//!   webview could read what the person types), then the redirect comes back as a deep link
//!   (`<bundle id>:/oauth/callback`) or, as a fallback that also works in `tauri dev`, to a
//!   one-shot listener on `127.0.0.1` with a random port.
//! - **The protocol** ([`remy_id_client`]): PKCE S256, state, nonce, the code exchange as a
//!   public client, id_token checks against Remy ID's JWKS, userinfo, single-flight refresh with
//!   rotation, revocation on sign-out.
//! - **Storage**: the refresh token in the OS keychain; the access token in memory. The page gets
//!   the person ([`User`]) and short-lived access tokens, never the refresh token.
//! - **Phones** (plans/mobile-sign-in.md): the system sign-in sheet (iOS
//!   `ASWebAuthenticationSession`, Android Auth Tab, a Custom Tab on older browsers), and with
//!   `nativeApple` Apple's own Sign in with Apple sheet on iPhone/iPad, traded for Remy ID tokens
//!   with the token-exchange grant. Google signs in through Remy ID's page everywhere. The
//!   Android session is kept with a key in the Android Keystore.
//!
//! ```no_run
//! # fn main() {
//! tauri::Builder::default()
//!     .plugin(tauri_plugin_deep_link::init()) // before remy-id; its scheme in tauri.conf.json
//!     .plugin(tauri_plugin_remy_id::init())   // reads plugins.remy-id from tauri.conf.json
//! #   ;
//! # }
//! ```
//!
//! The page (with the `tauri-plugin-remy-id-api` package):
//!
//! ```ts
//! import { invoke } from "@tauri-apps/api/core";
//! import { createRemyId } from "tauri-plugin-remy-id-api";
//! const remyId = createRemyId(invoke);
//! const user = await remyId.signIn();                        // email code, or any method
//! const viaApple = await remyId.signIn({ provider: "apple" }); // the Apple button
//! const token = await remyId.accessToken();
//! ```

use std::sync::Arc;

use tauri::plugin::{Builder as PluginBuilder, TauriPlugin};
use tauri::{Manager, Runtime};

mod commands;
mod config;
mod error;
mod flow;
mod loopback;
mod mobile;

pub use config::{Config, Settings, Via};
pub use error::{Error, Result};
pub use flow::{OpenUrl, RemyId, SignInOptions};
pub use mobile::{AuthSession, BoxFuture, NativeProviders};
pub use remy_id_client::{self as client, Provider, SignOutOutcome, TokenStore, Url, User};

/// Sets up the plugin from `plugins.remy-id` in `tauri.conf.json` alone.
pub fn init<R: Runtime>() -> TauriPlugin<R, Option<Config>> {
    Builder::new().build()
}

/// Sets up the plugin, with settings that override `tauri.conf.json`, and the seams.
#[derive(Default)]
pub struct Builder {
    overrides: Config,
    store: Option<Arc<dyn TokenStore>>,
    open_url: Option<OpenUrl>,
    auth_session: Option<Arc<dyn AuthSession>>,
    native_providers: Option<Arc<dyn NativeProviders>>,
}

impl Builder {
    pub fn new() -> Self {
        Self::default()
    }

    /// Remy ID's issuer or origin (overrides `plugins.remy-id.issuer`).
    pub fn issuer(mut self, issuer: impl Into<String>) -> Self {
        self.overrides.issuer = Some(issuer.into());
        self
    }

    /// The app's native client id (overrides `plugins.remy-id.clientId`).
    pub fn client_id(mut self, client_id: impl Into<String>) -> Self {
        self.overrides.client_id = Some(client_id.into());
        self
    }

    /// The deep-link redirect (default `<bundle id>:/oauth/callback`).
    pub fn redirect_uri(mut self, redirect_uri: impl Into<String>) -> Self {
        self.overrides.redirect_uri = Some(redirect_uri.into());
        self
    }

    /// The loopback redirect as registered, without a port (default `http://127.0.0.1/callback`).
    pub fn loopback_redirect_uri(mut self, uri: impl Into<String>) -> Self {
        self.overrides.loopback_redirect_uri = Some(uri.into());
        self
    }

    /// The default way to sign in (default [`Via::Auto`]).
    pub fn via(mut self, via: Via) -> Self {
        self.overrides.via = Some(via);
        self
    }

    /// Scopes (default `openid profile email offline_access`).
    pub fn scopes<I: IntoIterator<Item = S>, S: Into<String>>(mut self, scopes: I) -> Self {
        self.overrides.scopes = Some(scopes.into_iter().map(Into::into).collect());
        self
    }

    /// The app's resource, `api://<app id>` (overrides `plugins.remy-id.resource`): access tokens
    /// become JWTs the app's API checks locally.
    pub fn resource(mut self, resource: impl Into<String>) -> Self {
        self.overrides.resource = Some(resource.into());
        self
    }

    /// iPhone/iPad: Apple's own Sign in with Apple sheet instead of Remy ID's page
    /// (overrides `plugins.remy-id.nativeApple`).
    pub fn native_apple(mut self, on: bool) -> Self {
        self.overrides.native_apple = Some(on);
        self
    }

    /// How long a sign-in waits for the redirect (default 10 minutes).
    pub fn sign_in_timeout(mut self, timeout: std::time::Duration) -> Self {
        self.overrides.sign_in_timeout_secs = Some(timeout.as_secs().max(1));
        self
    }

    /// Where the refresh token is kept. Default: the OS keychain (service = bundle identifier);
    /// Android: app storage encrypted with an Android Keystore key.
    pub fn token_store(mut self, store: Arc<dyn TokenStore>) -> Self {
        self.store = Some(store);
        self
    }

    /// How the authorization URL is opened (default: the system browser). Tests and the example
    /// app's proof hand it to a script instead.
    pub fn open_url_with<F>(mut self, open: F) -> Self
    where
        F: Fn(&Url) -> std::result::Result<(), String> + Send + Sync + 'static,
    {
        self.open_url = Some(Arc::new(open));
        self
    }

    /// Replaces the phone's sign-in sheet (or gives desktop one, for `via: "sheet"`).
    pub fn auth_session(mut self, session: Arc<dyn AuthSession>) -> Self {
        self.auth_session = Some(session);
        self
    }

    /// Replaces the native provider sign-ins (default: Sign in with Apple on iPhone/iPad when
    /// `nativeApple` is on; nothing elsewhere).
    pub fn native_providers(mut self, providers: Arc<dyn NativeProviders>) -> Self {
        self.native_providers = Some(providers);
        self
    }

    pub fn build<R: Runtime>(self) -> TauriPlugin<R, Option<Config>> {
        PluginBuilder::<R, Option<Config>>::new("remy-id")
            .invoke_handler(tauri::generate_handler![
                commands::sign_in,
                commands::cancel_sign_in,
                commands::current_user,
                commands::access_token,
                commands::sign_out,
            ])
            .setup(move |app, api| {
                let identifier = app.config().identifier.clone();
                let settings = api
                    .config()
                    .clone()
                    .unwrap_or_default()
                    .overlay(self.overrides)
                    .resolve(&identifier)?;
                #[allow(unused_mut)]
                let (mut store, mut auth_session, mut native_providers) =
                    (self.store, self.auth_session, self.native_providers);
                #[cfg(mobile)]
                {
                    let handle = mobile::register(&api)?;
                    let (sheet, providers) = mobile::defaults(&handle, settings.native_apple);
                    auth_session = auth_session.or(Some(sheet));
                    native_providers = native_providers.or(providers);
                    #[cfg(target_os = "android")]
                    if store.is_none() {
                        store = Some(Arc::new(mobile::KeystoreStore {
                            handle,
                            key: settings.keychain_account.clone(),
                        }));
                    }
                }
                let store = match store {
                    Some(store) => store,
                    None => default_store(&settings)?,
                };
                let client = client::Client::new(settings.client.clone(), store)?;
                app.manage(RemyId::new(
                    app.clone(),
                    client,
                    settings,
                    self.open_url.unwrap_or_else(flow::system_browser),
                    auth_session,
                    native_providers,
                ));
                Ok(())
            })
            .build()
    }
}

#[cfg(all(feature = "keyring", not(target_os = "android")))]
fn default_store(settings: &Settings) -> Result<Arc<dyn TokenStore>> {
    Ok(Arc::new(client::KeyringStore::new(
        settings.keychain_service.clone(),
        settings.keychain_account.clone(),
    )))
}

#[cfg(not(all(feature = "keyring", not(target_os = "android"))))]
fn default_store(_settings: &Settings) -> Result<Arc<dyn TokenStore>> {
    Err(client::Error::Unsupported(
        "no keychain store in this build (the keyring feature is off): pass one with Builder::token_store".into(),
    )
    .into())
}

/// `app.remy_id()` from the app's own Rust code (an `App`, `AppHandle` or window).
pub trait RemyIdExt<R: Runtime> {
    /// The plugin's state. Panics if the plugin is not registered.
    fn remy_id(&self) -> RemyId<R>;
}

impl<R: Runtime, T: Manager<R>> RemyIdExt<R> for T {
    fn remy_id(&self) -> RemyId<R> {
        self.state::<RemyId<R>>().inner().clone()
    }
}
