//! The plugin's settings: `plugins.remy-id` in `tauri.conf.json` (so staging and production config
//! files can point at different Remy IDs), overridden by anything set on the [`crate::Builder`].

use std::time::Duration;

use remy_id_client::{RedirectKind, scheme_redirect_uri, validate_redirect_uri};
use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};

/// How the sign-in page is shown and how its redirect comes back.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Via {
    /// Desktop: `deepLink` when the OS can hand the app its redirect (a bundled macOS app, a
    /// registered scheme on Windows/Linux), else `loopback`. Mobile: `sheet`.
    Auto,
    /// The system browser, then the OS hands `redirectUri` back to the app (a private-use scheme,
    /// or a claimed https link).
    DeepLink,
    /// The system browser, then a one-shot HTTP listener on `127.0.0.1` and a random port
    /// (RFC 8252 §7.3). Works in `tauri dev` too.
    Loopback,
    /// The platform's sign-in sheet: iOS `ASWebAuthenticationSession`, Android Auth Tab (a
    /// Custom Tab on older browsers). The default on mobile; on desktop only with an
    /// [`crate::AuthSession`] given to the [`crate::Builder`].
    Sheet,
}

/// `plugins.remy-id` in `tauri.conf.json`. Every field is optional there; `issuer` and `clientId`
/// must come from here or from the [`crate::Builder`].
///
/// ```json
/// "plugins": {
///   "remy-id": {
///     "issuer": "https://remy-id.ubuntusoftware.net",
///     "clientId": "<your app's native client id>",
///     "resource": "api://<your app id>"
///   }
/// }
/// ```
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    /// Remy ID's issuer or origin, e.g. `https://remy-id.ubuntusoftware.net`.
    pub issuer: Option<String>,
    /// The app's native client id in Remy ID.
    pub client_id: Option<String>,
    /// The deep-link redirect. Default: `<bundle identifier, lowercased>:/oauth/callback`.
    pub redirect_uri: Option<String>,
    /// The loopback redirect as registered (no port). Default: `http://127.0.0.1/callback`.
    pub loopback_redirect_uri: Option<String>,
    /// Default for `signIn({ via })`. Default: `auto`.
    pub via: Option<Via>,
    /// Scopes. Default: `openid profile email offline_access`.
    pub scopes: Option<Vec<String>>,
    /// The app's resource, `api://<app id>` (`bun run setup app` prints it): access tokens are then
    /// JWTs the app's API checks locally against Remy ID's JWKS. Default: none (opaque tokens).
    pub resource: Option<String>,
    /// Keychain service of the stored session. Default: the bundle identifier.
    pub keychain_service: Option<String>,
    /// How long a sign-in waits for the redirect, in seconds. Default: 600.
    pub sign_in_timeout_secs: Option<u64>,
    /// iPhone/iPad: Sign in with Apple uses Apple's own sheet (Face ID) and Remy ID's token
    /// exchange, as App Review expects, instead of Remy ID's web page. Needs the Sign in with Apple
    /// capability on the app's App ID; the plugin's build adds the entitlement when this is on.
    /// Default: false (every platform uses Remy ID's page for Apple).
    pub native_apple: Option<bool>,
}

impl Config {
    /// `self` with every field `overrides` sets replaced.
    pub(crate) fn overlay(self, overrides: Config) -> Config {
        Config {
            issuer: overrides.issuer.or(self.issuer),
            client_id: overrides.client_id.or(self.client_id),
            redirect_uri: overrides.redirect_uri.or(self.redirect_uri),
            loopback_redirect_uri: overrides
                .loopback_redirect_uri
                .or(self.loopback_redirect_uri),
            via: overrides.via.or(self.via),
            scopes: overrides.scopes.or(self.scopes),
            resource: overrides.resource.or(self.resource),
            keychain_service: overrides.keychain_service.or(self.keychain_service),
            sign_in_timeout_secs: overrides.sign_in_timeout_secs.or(self.sign_in_timeout_secs),
            native_apple: overrides.native_apple.or(self.native_apple),
        }
    }

    /// Fills the defaults from the bundle identifier and checks everything.
    pub(crate) fn resolve(self, bundle_identifier: &str) -> Result<Settings> {
        let missing = |what: &str| {
            Error::from(remy_id_client::Error::Config(format!(
                "plugins.remy-id.{what} is not set (tauri.conf.json, or tauri_plugin_remy_id::Builder)"
            )))
        };
        let issuer = self.issuer.ok_or_else(|| missing("issuer"))?;
        let client_id = self.client_id.ok_or_else(|| missing("clientId"))?;
        let mut client = remy_id_client::Config::new(&issuer, &client_id)?;
        if let Some(scopes) = self.scopes {
            client = client.with_scopes(scopes);
        }
        if let Some(resource) = self.resource {
            client = client.with_resource(resource);
        }
        client.validate()?;

        let redirect_uri = self
            .redirect_uri
            .unwrap_or_else(|| scheme_redirect_uri(bundle_identifier));
        if validate_redirect_uri(&redirect_uri)? == RedirectKind::Loopback {
            return Err(config_error(
                "redirectUri is the deep-link redirect; put a loopback one in loopbackRedirectUri",
            ));
        }
        let loopback_redirect_uri = self
            .loopback_redirect_uri
            .unwrap_or_else(|| "http://127.0.0.1/callback".into());
        let loopback = url::Url::parse(&loopback_redirect_uri)
            .map_err(|e| config_error(&format!("loopbackRedirectUri: {e}")))?;
        if validate_redirect_uri(&loopback_redirect_uri)? != RedirectKind::Loopback
            || loopback.port().is_some()
        {
            return Err(config_error(
                "loopbackRedirectUri must be http://127.0.0.1/<path> (or [::1] / localhost) with no port: the port is picked per sign-in",
            ));
        }

        Ok(Settings {
            keychain_service: self
                .keychain_service
                .unwrap_or_else(|| bundle_identifier.to_string()),
            keychain_account: format!("remy-id:{}", client.client_id),
            client,
            redirect_uri,
            loopback,
            via: self.via.unwrap_or(Via::Auto),
            sign_in_timeout: Duration::from_secs(self.sign_in_timeout_secs.unwrap_or(600)),
            native_apple: self.native_apple.unwrap_or(false),
        })
    }
}

fn config_error(message: &str) -> Error {
    remy_id_client::Error::Config(message.to_string()).into()
}

/// [`Config`] with the defaults filled in and checked.
#[derive(Debug, Clone)]
pub struct Settings {
    pub client: remy_id_client::Config,
    pub redirect_uri: String,
    pub loopback: url::Url,
    pub via: Via,
    pub keychain_service: String,
    pub keychain_account: String,
    pub sign_in_timeout: Duration,
    pub native_apple: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> Config {
        serde_json::from_value(serde_json::json!({
            "issuer": "http://localhost:5174",
            "clientId": "remy-id-example"
        }))
        .unwrap()
    }

    #[test]
    fn defaults_follow_the_bundle_identifier() {
        let s = base().resolve("net.ubuntusoftware.RemyId.Example").unwrap();
        assert_eq!(
            s.redirect_uri,
            "net.ubuntusoftware.remyid.example:/oauth/callback"
        );
        assert_eq!(s.loopback.as_str(), "http://127.0.0.1/callback");
        assert_eq!(s.via, Via::Auto);
        assert_eq!(s.keychain_service, "net.ubuntusoftware.RemyId.Example");
        assert_eq!(s.keychain_account, "remy-id:remy-id-example");
        assert_eq!(s.sign_in_timeout, Duration::from_secs(600));
        assert!(!s.native_apple);
        assert!(s.client.scopes.iter().any(|x| x == "offline_access"));
        assert_eq!(s.client.resource, None);
    }

    #[test]
    fn the_resource_goes_to_the_client() {
        let mut v = serde_json::json!({ "issuer": "http://localhost:5174", "clientId": "a" });
        v["resource"] = serde_json::json!("api://example");
        let s = serde_json::from_value::<Config>(v)
            .unwrap()
            .resolve("net.example.app")
            .unwrap();
        assert_eq!(s.client.resource.as_deref(), Some("api://example"));
    }

    #[test]
    fn builder_values_override_the_config_file() {
        let overrides = Config {
            client_id: Some("other".into()),
            via: Some(Via::Loopback),
            ..Config::default()
        };
        let s = base()
            .overlay(overrides)
            .resolve("net.example.app")
            .unwrap();
        assert_eq!(s.client.client_id, "other");
        assert_eq!(s.via, Via::Loopback);
        assert_eq!(s.client.issuer_str(), "http://localhost:5174");
    }

    #[test]
    fn refuses_bad_settings() {
        assert!(Config::default().resolve("net.example.app").is_err());
        let bad = |patch: serde_json::Value| {
            let mut v = serde_json::json!({ "issuer": "http://localhost:5174", "clientId": "a" });
            v.as_object_mut()
                .unwrap()
                .extend(patch.as_object().unwrap().clone());
            serde_json::from_value::<Config>(v)
                .map_err(|e| e.to_string())
                .and_then(|c| c.resolve("net.example.app").map_err(|e| e.to_string()))
                .is_err()
        };
        assert!(bad(
            serde_json::json!({ "redirectUri": "http://127.0.0.1/callback" })
        ));
        assert!(bad(serde_json::json!({ "redirectUri": "app:/callback" })));
        assert!(bad(
            serde_json::json!({ "loopbackRedirectUri": "http://127.0.0.1:8080/cb" })
        ));
        assert!(bad(
            serde_json::json!({ "loopbackRedirectUri": "net.example.app:/cb" })
        ));
        assert!(bad(serde_json::json!({ "scopes": ["email"] })));
        assert!(bad(
            serde_json::json!({ "issuer": "http://remy-id.example.net" })
        ));
        assert!(bad(serde_json::json!({ "unknownField": true })));
        assert!(bad(serde_json::json!({ "resource": "example" })));
        // a single-label bundle identifier cannot be a scheme
        assert!(base().resolve("app").is_err());
    }
}
