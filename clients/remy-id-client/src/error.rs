//! Typed errors. [`Error::code`] is the stable name the Tauri plugin sends to the page and the
//! TypeScript package exposes as `RemyIdErrorCode`; change one, change both.

use crate::jwt::TokenError;

/// Everything that can go wrong while signing in, refreshing or signing out.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum Error {
    /// The app's settings are wrong (issuer, client id, redirect URI, scopes).
    #[error("configuration: {0}")]
    Config(String),

    /// Remy ID could not be reached (offline, DNS, TLS, timeout). Nothing was changed: a stored
    /// session stays stored, and the call can be retried.
    #[error("network: {0}")]
    Network(#[source] reqwest::Error),

    /// The discovery document is missing, malformed, or names another issuer.
    #[error("discovery: {0}")]
    Discovery(String),

    /// The callback carries a `state` this sign-in did not send: it is ignored, no code is
    /// exchanged.
    #[error("the callback's state is not the one this sign-in sent; ignored")]
    StateMismatch,

    /// The callback's `iss` (RFC 9207) is missing or names another issuer.
    #[error("the callback's issuer is {found:?}, expected {expected}")]
    IssuerMismatch {
        expected: String,
        found: Option<String>,
    },

    /// Remy ID sent the person back with an error (`access_denied`, `invalid_request`, ...).
    #[error("Remy ID refused the sign-in: {error}{}", suffix(.description))]
    Authorization {
        error: String,
        description: Option<String>,
    },

    /// The token endpoint answered with an error the client cannot recover from by signing out.
    #[error("token endpoint: HTTP {status} {error}{}", suffix(.description))]
    Token {
        status: u16,
        error: String,
        description: Option<String>,
    },

    /// The id_token failed a check (signature, issuer, audience, expiry, nonce).
    #[error("id_token: {0}")]
    IdToken(#[from] TokenError),

    /// An access token an app's API was handed failed a check ([`crate::AccessTokenVerifier`]):
    /// not a Remy ID access token for this app, expired, or signed by a key the JWKS no longer
    /// has. Answer 401.
    #[error("access token: {0}")]
    AccessToken(TokenError),

    /// The userinfo endpoint failed or answered for another subject.
    #[error("userinfo: {0}")]
    UserInfo(String),

    /// There is no session: nobody signed in, or Remy ID refused the refresh token (expired,
    /// revoked, or replayed after rotation, which revokes the whole family). The stored token
    /// has been deleted; sign in again.
    #[error("signed out: {reason}")]
    SignedOut { reason: String },

    /// The OS keychain refused to read, write or delete the refresh token.
    #[error("secure storage: {0}")]
    Storage(String),

    /// The sign-in was cancelled, superseded by a newer one, or timed out.
    #[error("sign-in cancelled: {0}")]
    Cancelled(String),

    /// Not built yet on this platform (the mobile phase: plans/mobile-sign-in.md).
    #[error("not supported yet: {0}")]
    Unsupported(String),

    /// The system browser could not be opened.
    #[error("could not open the system browser: {0}")]
    Browser(String),
}

impl Error {
    /// Stable snake_case code, the same one the TypeScript package's `RemyIdError.code` carries.
    pub fn code(&self) -> &'static str {
        match self {
            Error::Config(_) => "config",
            Error::Network(_) => "network",
            Error::Discovery(_) => "discovery",
            Error::StateMismatch => "state_mismatch",
            Error::IssuerMismatch { .. } => "issuer_mismatch",
            Error::Authorization { .. } => "authorization",
            Error::Token { .. } => "token",
            Error::IdToken(_) => "id_token",
            Error::AccessToken(_) => "access_token",
            Error::UserInfo(_) => "userinfo",
            Error::SignedOut { .. } => "signed_out",
            Error::Storage(_) => "storage",
            Error::Cancelled(_) => "cancelled",
            Error::Unsupported(_) => "unsupported",
            Error::Browser(_) => "browser",
        }
    }

    /// True for [`Error::SignedOut`]: the app should show its signed-out state.
    pub fn is_signed_out(&self) -> bool {
        matches!(self, Error::SignedOut { .. })
    }

    pub(crate) fn signed_out(reason: impl Into<String>) -> Self {
        Error::SignedOut {
            reason: reason.into(),
        }
    }
}

impl From<reqwest::Error> for Error {
    fn from(error: reqwest::Error) -> Self {
        Error::Network(error)
    }
}

fn suffix(description: &Option<String>) -> String {
    description
        .as_deref()
        .filter(|d| !d.is_empty())
        .map(|d| format!(" ({d})"))
        .unwrap_or_default()
}

/// `Result` with [`Error`].
pub type Result<T, E = Error> = std::result::Result<T, E>;
