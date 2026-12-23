// The commands the page can call as `plugin:remy-id|<command>`; `permissions/default.toml` allows
// them all (`remy-id:default` in the app's capability). The native part's own calls (the sign-in
// sheet, Sign in with Apple, the Android Keystore) are not listed, so no permission can grant them
// to the page: only the plugin's Rust calls them.
const COMMANDS: &[&str] = &[
    "sign_in",
    "cancel_sign_in",
    "current_user",
    "access_token",
    "sign_out",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .ios_path("ios")
        .android_path("android")
        .build();
    #[cfg(target_os = "macos")]
    apple_sign_in_entitlement();
}

/// `plugins.remy-id.nativeApple: true` adds the Sign in with Apple entitlement to the app's iOS
/// project (`tauri ios init` / `build`; nothing happens elsewhere), and turning it off takes away
/// the value this added. The App ID needs the capability too, or signing fails.
#[cfg(target_os = "macos")]
fn apple_sign_in_entitlement() {
    const KEY: &str = "com.apple.developer.applesignin";
    let on = tauri_plugin::plugin_config::<serde_json::Value>("remy-id")
        .and_then(|config| {
            config
                .get("nativeApple")
                .and_then(serde_json::Value::as_bool)
        })
        .unwrap_or(false);
    let ours = || plist::Value::Array(vec![plist::Value::String("Default".into())]);
    tauri_plugin::mobile::update_entitlements(|entitlements| {
        if on {
            entitlements.insert(KEY.into(), ours());
        } else if entitlements.get(KEY) == Some(&ours()) {
            entitlements.remove(KEY);
        }
    })
    .expect("remy-id: could not update the iOS entitlements");
}
