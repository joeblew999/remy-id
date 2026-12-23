//! The error the page receives: `{ code, message }`, where `code` is
//! [`remy_id_client::Error::code`] (the TypeScript package's `RemyIdErrorCode`).

use serde::ser::{Serialize, SerializeStruct, Serializer};

/// A [`remy_id_client::Error`] that serializes to `{ code, message }` for the page.
#[derive(Debug)]
pub struct Error(pub remy_id_client::Error);

impl Error {
    pub fn code(&self) -> &'static str {
        self.0.code()
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.fmt(f)
    }
}

impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(&self.0)
    }
}

impl From<remy_id_client::Error> for Error {
    fn from(error: remy_id_client::Error) -> Self {
        Error(error)
    }
}

impl Serialize for Error {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut s = serializer.serialize_struct("RemyIdError", 2)?;
        s.serialize_field("code", self.code())?;
        s.serialize_field("message", &self.0.to_string())?;
        s.end()
    }
}

/// `Result` with the plugin's [`Error`].
pub type Result<T, E = Error> = std::result::Result<T, E>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_code_and_message() {
        let e = Error(remy_id_client::Error::Cancelled("superseded".into()));
        assert_eq!(
            serde_json::to_value(&e).unwrap(),
            serde_json::json!({ "code": "cancelled", "message": "sign-in cancelled: superseded" })
        );
    }
}
