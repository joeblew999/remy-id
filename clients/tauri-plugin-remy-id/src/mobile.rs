//! The mobile half (plans/mobile-sign-in.md): the system sign-in sheet on every phone, plus native
//! Sign in with Apple on iPhone/iPad (`nativeApple`). Google signs in through Remy ID's page in the
//! sheet everywhere; a native Google button would be one more [`NativeProviders`] answer.
//!
//! The Swift (`ios/`) and Kotlin (`android/`) parts are called only from Rust
//! (`run_mobile_plugin_async`). No permission grants them to the page (Tauri checks the ACL before
//! it forwards a call to a native plugin), so the PKCE verifier, the raw nonce and the refresh
//! token never leave Rust.
//!
//! The two traits are also seams: an app, or a test, can give the [`crate::Builder`] its own.

use std::future::Future;
use std::pin::Pin;

use remy_id_client::{Provider, ProviderCredential, Url};

use crate::error::Result;

/// A boxed, sendable future (what the seams return, so they can be stored as trait objects).
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// The platform's sign-in sheet: iOS `ASWebAuthenticationSession` (it returns the redirect only to
/// the app that opened it), Android Auth Tab. The flow around it (PKCE, state, nonce, exchange,
/// keychain) is the one the desktop deep link uses; the sheet only shows the URL.
pub trait AuthSession: Send + Sync + 'static {
    /// Shows `authorize_url` and resolves with the URL the sheet ended at: the redirect to
    /// `redirect_uri`, with `code`, `state` and `iss`. `ephemeral`: without the browser's cookies
    /// ("use another account"). Closing the sheet resolves with `Error::Cancelled`.
    fn authenticate(
        &self,
        authorize_url: Url,
        redirect_uri: String,
        ephemeral: bool,
    ) -> BoxFuture<'static, Result<Url>>;
}

/// The platform's own provider sign-in (Apple's Face ID sheet on iPhone), traded for Remy ID tokens
/// with the token-exchange grant.
pub trait NativeProviders: Send + Sync + 'static {
    /// Whether `provider` signs in natively here. When not, the plugin opens Remy ID's page for it.
    fn offers(&self, provider: Provider) -> bool;

    /// Runs the provider's sign-in. `nonce_hash` (hex SHA-256 of a raw nonce that stays in Rust)
    /// goes into the provider's request, which binds it into its identity token.
    fn sign_in(
        &self,
        provider: Provider,
        nonce_hash: String,
    ) -> BoxFuture<'static, Result<ProviderCredential>>;
}

#[cfg(mobile)]
pub(crate) use native::*;

#[cfg(mobile)]
mod native {
    use std::sync::Arc;

    use remy_id_client::{Error as CoreError, Provider, ProviderCredential, Url};
    use serde::de::DeserializeOwned;
    use serde::{Deserialize, Serialize};
    use tauri::Runtime;
    use tauri::plugin::mobile::PluginInvokeError;
    use tauri::plugin::{PluginApi, PluginHandle};

    use super::{AuthSession, BoxFuture, NativeProviders};
    use crate::error::Result;

    #[cfg(target_os = "ios")]
    tauri::ios_plugin_binding!(init_plugin_remy_id);

    /// Loads the Swift / Kotlin part.
    pub(crate) fn register<R: Runtime, C: DeserializeOwned>(
        api: &PluginApi<R, C>,
    ) -> Result<PluginHandle<R>> {
        #[cfg(target_os = "ios")]
        let handle = api.register_ios_plugin(init_plugin_remy_id);
        #[cfg(target_os = "android")]
        let handle =
            api.register_android_plugin("net.ubuntusoftware.remyid.plugin", "RemyIdPlugin");
        handle.map_err(|e| {
            CoreError::Unsupported(format!("the plugin's native part did not load: {e}")).into()
        })
    }

    /// What a rejected native call means. `cancelled` is the person closing the sheet.
    fn native_error(
        e: PluginInvokeError,
        other: impl FnOnce(String, String) -> CoreError,
    ) -> CoreError {
        match e {
            PluginInvokeError::InvokeRejected(r) => {
                let message = r.message.unwrap_or_default();
                match r.code.as_deref() {
                    Some("cancelled") => CoreError::Cancelled(message),
                    Some("unsupported") => CoreError::Unsupported(message),
                    code => other(code.unwrap_or("failed").to_string(), message),
                }
            }
            e => other("failed".into(), e.to_string()),
        }
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct SheetArgs {
        url: String,
        callback_scheme: String,
        callback_url: String,
        ephemeral: bool,
    }

    #[derive(Deserialize)]
    struct SheetResult {
        url: String,
    }

    /// The sheet, through the native part's `authSession`.
    pub(crate) struct Sheet<R: Runtime>(pub(crate) PluginHandle<R>);

    impl<R: Runtime> AuthSession for Sheet<R> {
        fn authenticate(
            &self,
            authorize_url: Url,
            redirect_uri: String,
            ephemeral: bool,
        ) -> BoxFuture<'static, Result<Url>> {
            let handle = self.0.clone();
            Box::pin(async move {
                let callback_scheme = redirect_uri
                    .split_once(':')
                    .map(|(scheme, _)| scheme.to_string())
                    .unwrap_or_default();
                let args = SheetArgs {
                    url: authorize_url.to_string(),
                    callback_scheme,
                    callback_url: redirect_uri,
                    ephemeral,
                };
                let done: SheetResult = handle
                    .run_mobile_plugin_async("authSession", args)
                    .await
                    .map_err(|e| {
                    native_error(e, |code, message| {
                        CoreError::Browser(format!("the sign-in sheet failed ({code}): {message}"))
                    })
                })?;
                Url::parse(&done.url).map_err(|e| {
                    CoreError::Browser(format!("the sign-in sheet returned no URL: {e}")).into()
                })
            })
        }
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct AppleArgs {
        nonce_hash: String,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct AppleResult {
        authorization_code: String,
        #[serde(default)]
        given_name: Option<String>,
        #[serde(default)]
        family_name: Option<String>,
    }

    /// Native Sign in with Apple, through the native part's `appleSignIn` (iPhone/iPad only).
    pub(crate) struct AppleButton<R: Runtime>(pub(crate) PluginHandle<R>);

    impl<R: Runtime> NativeProviders for AppleButton<R> {
        fn offers(&self, provider: Provider) -> bool {
            cfg!(target_os = "ios") && provider == Provider::Apple
        }

        fn sign_in(
            &self,
            provider: Provider,
            nonce_hash: String,
        ) -> BoxFuture<'static, Result<ProviderCredential>> {
            let handle = self.0.clone();
            Box::pin(async move {
                if provider != Provider::Apple {
                    return Err(CoreError::Unsupported(format!(
                        "no native {} sign-in here",
                        provider.as_str()
                    ))
                    .into());
                }
                let apple: AppleResult = handle
                    .run_mobile_plugin_async("appleSignIn", AppleArgs { nonce_hash })
                    .await
                    .map_err(|e| {
                        native_error(e, |error, message| CoreError::Authorization {
                            error,
                            description: Some(message),
                        })
                    })?;
                // Apple gives the name only the first time a person signs in to the app.
                let name = [apple.given_name, apple.family_name]
                    .into_iter()
                    .flatten()
                    .map(|part| part.trim().to_string())
                    .filter(|part| !part.is_empty())
                    .collect::<Vec<_>>()
                    .join(" ");
                Ok(ProviderCredential::Apple {
                    authorization_code: apple.authorization_code,
                    name: (!name.is_empty()).then_some(name),
                })
            })
        }
    }

    /// The default sheet and providers for this phone.
    pub(crate) fn defaults<R: Runtime>(
        handle: &PluginHandle<R>,
        native_apple: bool,
    ) -> (Arc<dyn AuthSession>, Option<Arc<dyn NativeProviders>>) {
        let sheet: Arc<dyn AuthSession> = Arc::new(Sheet(handle.clone()));
        let providers = (native_apple && cfg!(target_os = "ios"))
            .then(|| Arc::new(AppleButton(handle.clone())) as Arc<dyn NativeProviders>);
        (sheet, providers)
    }

    /// Android: the session in the app's private storage, encrypted with an AES key that lives in
    /// the Android Keystore and never leaves it (the native part's `storeLoad` / `storeSave` /
    /// `storeDelete`). The client calls a store on a blocking thread, so the blocking
    /// `run_mobile_plugin` is fine here. A backup restored to another device cannot be decrypted
    /// (the key stays on the device), so the session is dropped and the person signs in again.
    #[cfg(target_os = "android")]
    pub(crate) struct KeystoreStore<R: Runtime> {
        pub(crate) handle: PluginHandle<R>,
        pub(crate) key: String,
    }

    #[cfg(target_os = "android")]
    mod keystore {
        use remy_id_client::{StoreError, TokenStore};
        use serde::{Deserialize, Serialize};
        use tauri::Runtime;

        use super::KeystoreStore;

        #[derive(Serialize)]
        struct Key<'a> {
            key: &'a str,
        }

        #[derive(Serialize)]
        struct Save<'a> {
            key: &'a str,
            value: &'a str,
        }

        #[derive(Deserialize)]
        struct Loaded {
            #[serde(default)]
            value: Option<String>,
        }

        #[derive(Deserialize)]
        struct Done {}

        fn store_error(e: impl std::fmt::Display) -> StoreError {
            StoreError(format!("Android Keystore: {e}"))
        }

        impl<R: Runtime> TokenStore for KeystoreStore<R> {
            fn load(&self) -> Result<Option<String>, StoreError> {
                let loaded: Loaded = self
                    .handle
                    .run_mobile_plugin("storeLoad", Key { key: &self.key })
                    .map_err(store_error)?;
                Ok(loaded.value)
            }

            fn save(&self, secret: &str) -> Result<(), StoreError> {
                let _: Done = self
                    .handle
                    .run_mobile_plugin(
                        "storeSave",
                        Save {
                            key: &self.key,
                            value: secret,
                        },
                    )
                    .map_err(store_error)?;
                Ok(())
            }

            fn delete(&self) -> Result<(), StoreError> {
                let _: Done = self
                    .handle
                    .run_mobile_plugin("storeDelete", Key { key: &self.key })
                    .map_err(store_error)?;
                Ok(())
            }
        }
    }
}
