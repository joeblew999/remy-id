//! OpenID Provider metadata (`/.well-known/openid-configuration`).

use serde::Deserialize;
use url::Url;

use crate::config::{Config, check_secure};
use crate::error::{Error, Result};

/// The parts of Remy ID's discovery document a native app uses.
#[derive(Debug, Clone, Deserialize)]
pub struct Discovery {
    pub issuer: String,
    pub authorization_endpoint: Url,
    pub token_endpoint: Url,
    pub jwks_uri: Url,
    #[serde(default)]
    pub userinfo_endpoint: Option<Url>,
    #[serde(default)]
    pub revocation_endpoint: Option<Url>,
    #[serde(default)]
    pub end_session_endpoint: Option<Url>,
    #[serde(default)]
    pub code_challenge_methods_supported: Vec<String>,
    /// RFC 9207: when true, every authorization response carries `iss`, and it is required.
    #[serde(default)]
    pub authorization_response_iss_parameter_supported: bool,
    #[serde(default)]
    pub token_endpoint_auth_methods_supported: Vec<String>,
    /// Includes the token-exchange grant once Remy ID offers native sign-in.
    #[serde(default)]
    pub grant_types_supported: Vec<String>,
}

/// Where the discovery document of `config.issuer` lives.
pub(crate) fn discovery_url(config: &Config) -> Result<Url> {
    let base = config.issuer_str();
    Url::parse(&format!("{base}/.well-known/openid-configuration"))
        .map_err(|e| Error::Config(format!("discovery URL: {e}")))
}

impl Discovery {
    /// Checks the document against the configured issuer and what a public PKCE client needs.
    pub(crate) fn check(&self, config: &Config) -> Result<()> {
        let configured = config.issuer_str();
        let named = self.issuer.trim_end_matches('/');
        let issuer_ok = if config.issuer_is_origin() {
            // Configured as an origin: accept the issuer the document names on that same origin.
            Url::parse(named).is_ok_and(|u| u.origin() == config.issuer.origin())
        } else {
            named == configured
        };
        if !issuer_ok {
            return Err(Error::Discovery(format!(
                "the document at {configured} names issuer {}; configure that issuer",
                self.issuer
            )));
        }
        for (what, url) in [
            ("authorization_endpoint", Some(&self.authorization_endpoint)),
            ("token_endpoint", Some(&self.token_endpoint)),
            ("jwks_uri", Some(&self.jwks_uri)),
            ("userinfo_endpoint", self.userinfo_endpoint.as_ref()),
            ("revocation_endpoint", self.revocation_endpoint.as_ref()),
        ] {
            if let Some(url) = url {
                check_secure(url, what).map_err(|e| Error::Discovery(e.to_string()))?;
            }
        }
        if !self.code_challenge_methods_supported.is_empty()
            && !self
                .code_challenge_methods_supported
                .iter()
                .any(|m| m == "S256")
        {
            return Err(Error::Discovery(
                "the issuer does not support PKCE S256".into(),
            ));
        }
        if !self.token_endpoint_auth_methods_supported.is_empty()
            && !self
                .token_endpoint_auth_methods_supported
                .iter()
                .any(|m| m == "none")
        {
            return Err(Error::Discovery(
                "the issuer does not accept public clients (token_endpoint_auth_methods_supported has no \"none\")".into(),
            ));
        }
        Ok(())
    }
}
