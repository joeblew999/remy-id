//! The commands the page calls (`plugin:remy-id|<name>`), typed for it by the TypeScript package
//! (`clients/js`). The refresh token never crosses this boundary.

use remy_id_client::{SignOutOutcome, User};
use serde::Deserialize;
use tauri::{AppHandle, Runtime, command};

use crate::RemyIdExt;
use crate::error::Result;
use crate::flow::SignInOptions;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct AccessTokenOptions {
    force_refresh: bool,
}

#[command]
pub(crate) async fn sign_in<R: Runtime>(
    app: AppHandle<R>,
    options: Option<SignInOptions>,
) -> Result<User> {
    app.remy_id().sign_in(options.unwrap_or_default()).await
}

#[command]
pub(crate) fn cancel_sign_in<R: Runtime>(app: AppHandle<R>) -> bool {
    app.remy_id().cancel_sign_in()
}

#[command]
pub(crate) async fn current_user<R: Runtime>(app: AppHandle<R>) -> Result<Option<User>> {
    app.remy_id().current_user().await
}

#[command]
pub(crate) async fn access_token<R: Runtime>(
    app: AppHandle<R>,
    options: Option<AccessTokenOptions>,
) -> Result<String> {
    let force = options.unwrap_or_default().force_refresh;
    app.remy_id().access_token(force).await
}

#[command]
pub(crate) async fn sign_out<R: Runtime>(app: AppHandle<R>) -> Result<SignOutOutcome> {
    app.remy_id().sign_out().await
}
