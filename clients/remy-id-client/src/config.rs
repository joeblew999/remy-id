//! What an app supplies: its Remy ID, its client id, its scopes. Plus the redirect URI rules
//! Remy ID enforces for native clients (`validateRedirectUri` in `src/lib/admin.ts`), checked here
//! too so a wrong URI fails in the app with a clear message instead of on Remy ID's error page.

use std::time::Duration;

use url::Url;

use crate::error::{Error, Result};

/// The scopes a native app asks for by default. `offline_access` is what makes Remy ID issue a
/// refresh token (30 days, rotating), so the person stays signed in across launches.
pub const DEFAULT_SCOPES: &[&str] = &["openid", "profile", "email", "offline_access"];

/// Settings for one app.
#[derive(Debug, Clone)]
pub struct Config {
    /// Remy ID's issuer, or just its origin. Remy ID's issuer is `<origin>/api/auth`; an origin
    /// such as `https://remy-id.ubuntusoftware.net` is accepted too, and the issuer its discovery
    /// document names (same origin) is then the one every check uses.
    pub issuer: Url,
    /// This app's native client id, registered in Remy ID (`bun run admin clients register
    /// --type native`).
    pub client_id: String,
    /// Scopes to ask for. Must include `openid`.
    pub scopes: Vec<String>,
    /// The app's resource (RFC 8707), `api://<app id>` (`bun run setup app` prints it). Sent with
    /// every sign-in and refresh, so the access tokens are JWTs the app's API checks locally
    /// ([`crate::AccessTokenVerifier`]). `None`: opaque access tokens, as before.
    pub resource: Option<String>,
    /// Refresh the access token when it has less than this left.
    pub refresh_margin: Duration,
    /// Clock skew allowed when checking `exp`, `iat` and `nbf`.
    pub leeway: Duration,
    /// Timeout for each HTTP request.
    pub http_timeout: Duration,
}

impl Config {
    /// Settings with the default scopes, a 60-second refresh margin and leeway, and a 30-second
    /// HTTP timeout.
    pub fn new(issuer: &str, client_id: &str) -> Result<Self> {
        let issuer = Url::parse(issuer.trim())
            .map_err(|e| Error::Config(format!("issuer {issuer:?} is not a URL: {e}")))?;
        let config = Config {
            issuer,
            client_id: client_id.trim().to_string(),
            scopes: DEFAULT_SCOPES.iter().map(|s| s.to_string()).collect(),
            resource: None,
            refresh_margin: Duration::from_secs(60),
            leeway: Duration::from_secs(60),
            http_timeout: Duration::from_secs(30),
        };
        config.validate()?;
        Ok(config)
    }

    /// Replaces the scopes.
    pub fn with_scopes<I: IntoIterator<Item = S>, S: Into<String>>(mut self, scopes: I) -> Self {
        self.scopes = scopes.into_iter().map(Into::into).collect();
        self
    }

    /// Sets the app's resource (see [`Config::resource`]).
    pub fn with_resource(mut self, resource: impl Into<String>) -> Self {
        self.resource = Some(resource.into().trim().to_string());
        self
    }

    /// Checks the settings: an https issuer (http only on loopback), a client id, `openid`, and a
    /// resource that is an absolute URI without a fragment.
    pub fn validate(&self) -> Result<()> {
        check_secure(&self.issuer, "issuer")?;
        if self.issuer.query().is_some() || self.issuer.fragment().is_some() {
            return Err(Error::Config("the issuer has no query or fragment".into()));
        }
        if self.client_id.is_empty() {
            return Err(Error::Config("client_id is empty".into()));
        }
        if !self.scopes.iter().any(|s| s == "openid") {
            return Err(Error::Config("scopes must include openid".into()));
        }
        if let Some(resource) = &self.resource {
            check_resource(resource)?;
        }
        Ok(())
    }

    /// The issuer as configured, without a trailing slash.
    pub fn issuer_str(&self) -> &str {
        self.issuer.as_str().trim_end_matches('/')
    }

    /// True when only an origin was configured (no path).
    pub(crate) fn issuer_is_origin(&self) -> bool {
        self.issuer.path() == "/" || self.issuer.path().is_empty()
    }
}

/// A resource indicator (RFC 8707 §2): an absolute URI with no fragment.
pub(crate) fn check_resource(resource: &str) -> Result<()> {
    match Url::parse(resource) {
        Ok(_) if !resource.contains('#') => Ok(()),
        _ => Err(Error::Config(format!(
            "resource {resource:?} must be an absolute URI without a fragment, e.g. api://<app id>"
        ))),
    }
}

/// https, or http to a loopback host (local development against `http://localhost:5174`).
pub(crate) fn check_secure(url: &Url, what: &str) -> Result<()> {
    match url.scheme() {
        "https" => Ok(()),
        "http" if is_loopback_host(url) => Ok(()),
        _ => Err(Error::Config(format!(
            "{what} must be https (http only for localhost): {url}"
        ))),
    }
}

pub(crate) fn is_loopback_host(url: &Url) -> bool {
    matches!(
        url.host(),
        Some(url::Host::Domain("localhost"))
            | Some(url::Host::Ipv4(std::net::Ipv4Addr::LOCALHOST))
            | Some(url::Host::Ipv6(std::net::Ipv6Addr::LOCALHOST))
    )
}

/// The kinds of redirect URI a native app can use (RFC 8252 §7).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RedirectKind {
    /// `net.example.app:/oauth/callback`: a private-use reverse-DNS scheme in path form (§7.1).
    PrivateUseScheme,
    /// `http://127.0.0.1:<any port>/callback`: register it without the port (§7.3).
    Loopback,
    /// `https://app.example/oauth/callback`: a claimed link (universal link / App Link, §7.2).
    ClaimedHttps,
}

/// Checks a redirect URI the way Remy ID checks a native client's, and says which kind it is.
pub fn validate_redirect_uri(uri: &str) -> Result<RedirectKind> {
    let refuse = |why: &str| Err(Error::Config(format!("redirect URI {uri:?}: {why}")));
    if uri.is_empty() {
        return refuse("empty");
    }
    if uri.contains('#') {
        return refuse("must not contain a fragment (#)");
    }
    if uri.contains('*') {
        return refuse("must not contain a wildcard (*)");
    }
    let Ok(parsed) = Url::parse(uri) else {
        return refuse("not a URL");
    };
    match parsed.scheme() {
        "https" if is_loopback_host(&parsed) => {
            refuse("loopback redirects use http://127.0.0.1/<path>, not https")
        }
        "https" => Ok(RedirectKind::ClaimedHttps),
        "http" if is_loopback_host(&parsed) => Ok(RedirectKind::Loopback),
        "http" => refuse("http is only for 127.0.0.1, [::1] or localhost"),
        "javascript" | "data" | "file" | "vbscript" | "blob" => refuse("disallowed scheme"),
        _ => {
            let raw_scheme = &uri[..uri.find(':').unwrap_or(0)];
            if !is_reverse_dns_scheme(raw_scheme) {
                return refuse(
                    "the scheme must be a lowercase reverse-DNS name with at least 2 labels (the bundle identifier)",
                );
            }
            let rest = &uri[raw_scheme.len() + 1..];
            if rest.starts_with("//") || !rest.starts_with('/') {
                return refuse("use the path form scheme:/path, with no host");
            }
            Ok(RedirectKind::PrivateUseScheme)
        }
    }
}

/// `^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$`, as Remy ID's `REVERSE_DNS_SCHEME_RE`.
fn is_reverse_dns_scheme(scheme: &str) -> bool {
    let mut labels = scheme.split('.');
    let first = labels.next().unwrap_or_default();
    let label_ok = |l: &str| {
        !l.is_empty()
            && l.bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    };
    let mut rest = 0;
    for label in labels {
        if !label_ok(label) {
            return false;
        }
        rest += 1;
    }
    rest >= 1 && label_ok(first) && first.as_bytes()[0].is_ascii_lowercase()
}

/// The custom-scheme redirect URI an app with this bundle identifier registers:
/// `<identifier lowercased>:/oauth/callback`.
pub fn scheme_redirect_uri(bundle_identifier: &str) -> String {
    format!("{}:/oauth/callback", bundle_identifier.to_ascii_lowercase())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_what_remy_id_accepts_for_native_clients() {
        use RedirectKind::*;
        for (uri, kind) in [
            (
                "net.ubuntusoftware.remyid.example:/oauth/callback",
                PrivateUseScheme,
            ),
            ("com.example.app-1:/cb", PrivateUseScheme),
            ("http://127.0.0.1/callback", Loopback),
            ("http://127.0.0.1:52096/callback", Loopback),
            ("http://[::1]/callback", Loopback),
            ("http://localhost/callback", Loopback),
            ("https://app.example.net/oauth/callback", ClaimedHttps),
        ] {
            assert_eq!(validate_redirect_uri(uri).unwrap(), kind, "{uri}");
        }
    }

    #[test]
    fn refuses_what_remy_id_refuses() {
        for uri in [
            "",
            "remy:/oauth/callback",              // one label
            "Net.Example.App:/oauth/callback",   // uppercase
            "net.example.app://oauth/callback",  // host form
            "net.example.app:oauth/callback",    // no leading slash
            "net.example.app:/oauth/callback#x", // fragment
            "net.example.*:/oauth/callback",     // wildcard
            "https://127.0.0.1/callback",        // https loopback
            "http://example.com/callback",       // http, not loopback
            "javascript:alert(1)",               // disallowed
            "1net.example:/cb",                  // starts with a digit
        ] {
            assert!(validate_redirect_uri(uri).is_err(), "{uri}");
        }
    }

    #[test]
    fn scheme_redirect_is_the_lowercased_bundle_identifier() {
        assert_eq!(
            scheme_redirect_uri("net.ubuntusoftware.RemyId.Example"),
            "net.ubuntusoftware.remyid.example:/oauth/callback"
        );
    }

    #[test]
    fn config_requires_https_or_loopback_and_openid() {
        assert!(Config::new("https://remy-id.ubuntusoftware.net", "app").is_ok());
        assert!(Config::new("http://localhost:5174", "app").is_ok());
        assert!(Config::new("http://remy-id.ubuntusoftware.net", "app").is_err());
        assert!(Config::new("https://remy-id.ubuntusoftware.net", " ").is_err());
        let no_openid = Config::new("https://remy-id.ubuntusoftware.net", "app")
            .unwrap()
            .with_scopes(["email"]);
        assert!(no_openid.validate().is_err());
    }

    #[test]
    fn a_resource_is_an_absolute_uri_without_a_fragment() {
        let config = Config::new("https://remy-id.ubuntusoftware.net", "app").unwrap();
        assert!(
            config
                .clone()
                .with_resource("api://remy-sport")
                .validate()
                .is_ok()
        );
        for bad in ["remy-sport", "", "api://remy-sport#x"] {
            assert!(
                config.clone().with_resource(bad).validate().is_err(),
                "{bad}"
            );
        }
    }
}
