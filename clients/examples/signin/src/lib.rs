//! Example app: signs in with Remy ID through `tauri-plugin-remy-id`. Its whole Remy ID setup is
//! the two plugin lines below plus `plugins` in `tauri.conf.json` and `remy-id:default` in the
//! capability; the page (`ui/main.ts`) uses the TypeScript package.
//!
//! Proof mode (`bun run client:prove`): launched with `--proof <dir> --phase <name>`, the app
//! writes the authorization URL to `<dir>/authorize-url.txt` instead of opening a browser (the
//! script plays the person and the browser), and the page runs the phase and reports to
//! `<dir>/result-<phase>.json`. LaunchServices passes no environment, hence arguments.
//!
//! Proof mode only, and only in this example: at launch the app also copies the refresh token
//! stored in the Keychain to `<dir>/keychain-<phase>.txt`, so the script can replay an old one
//! (another process reading the item would make macOS ask the person). The page never sees it.
//! Proof mode is desktop only; on a phone the app is the same apart from it (the sign-in sheet,
//! and Sign in with Apple when `nativeApple` is on).
//!
//! Proof mode also stands in for Apple's own sheet ([`ProofApple`]), so the token-exchange grant
//! runs end to end on a Mac against a local Remy ID and the fake Apple the script starts
//! (`bun run fake:providers`): the app writes the nonce hash to `<dir>/apple-nonce.txt`, the script
//! has the fake Apple issue an authorization code bound to it and writes `<dir>/apple-code.txt`.

use std::path::PathBuf;

use tauri::State;

struct Proof {
    dir: PathBuf,
    phase: String,
}

fn proof_args() -> Option<Proof> {
    let args: Vec<String> = std::env::args().collect();
    let value = |name: &str| {
        args.iter()
            .position(|a| a == name)
            .and_then(|i| args.get(i + 1))
            .cloned()
    };
    Some(Proof {
        dir: PathBuf::from(value("--proof")?),
        phase: value("--phase").unwrap_or_else(|| "sign-in".into()),
    })
}

/// The proof phase to run, or null in normal use.
#[tauri::command]
fn proof_phase(proof: State<'_, Option<Proof>>) -> Option<String> {
    proof.as_ref().map(|p| p.phase.clone())
}

/// Phones: `--sign-in-at-launch` (e.g. `xcrun simctl launch <device> <bundle id> --sign-in-at-launch`)
/// makes the page press "Use another account" itself, for simulators nobody can tap.
#[tauri::command]
fn sign_in_at_launch() -> bool {
    cfg!(mobile) && std::env::args().any(|a| a == "--sign-in-at-launch")
}

/// Writes the page's report for the proof script.
#[tauri::command]
fn proof_report(proof: State<'_, Option<Proof>>, report: serde_json::Value) -> Result<(), String> {
    let Some(proof) = proof.as_ref() else {
        return Err("not in proof mode".into());
    };
    let body = serde_json::to_string_pretty(&report).map_err(|e| e.to_string())?;
    std::fs::write(proof.dir.join(format!("result-{}.json", proof.phase)), body)
        .map_err(|e| e.to_string())
}

/// Proof mode: Sign in with Apple's sheet, played by the proof script with the fake Apple. On an
/// iPhone the plugin's own sheet (AuthenticationServices) answers the same call.
#[cfg(desktop)]
struct ProofApple {
    dir: PathBuf,
}

#[cfg(desktop)]
impl tauri_plugin_remy_id::NativeProviders for ProofApple {
    fn offers(&self, provider: tauri_plugin_remy_id::Provider) -> bool {
        provider == tauri_plugin_remy_id::Provider::Apple
    }

    fn sign_in(
        &self,
        _provider: tauri_plugin_remy_id::Provider,
        nonce_hash: String,
    ) -> tauri_plugin_remy_id::BoxFuture<
        'static,
        tauri_plugin_remy_id::Result<tauri_plugin_remy_id::client::ProviderCredential>,
    > {
        use tauri_plugin_remy_id::client::{Error, ProviderCredential};
        let dir = self.dir.clone();
        Box::pin(async move {
            let code_file = dir.join("apple-code.txt");
            let _ = std::fs::remove_file(&code_file);
            std::fs::write(dir.join("apple-nonce.txt"), &nonce_hash)
                .map_err(|e| Error::Cancelled(format!("proof: {e}")))?;
            for _ in 0..240 {
                if let Ok(code) = std::fs::read_to_string(&code_file)
                    && !code.trim().is_empty()
                {
                    return Ok(ProviderCredential::Apple {
                        authorization_code: code.trim().to_string(),
                        name: Some("Proof Person".into()),
                    });
                }
                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            }
            Err(Error::Cancelled("proof: no Apple code within 60 seconds".into()).into())
        })
    }
}

/// Proof mode: the stored refresh token at launch, for the script's replay check.
#[cfg(desktop)]
fn snapshot_keychain(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    use tauri::Manager;
    use tauri_plugin_remy_id::RemyIdExt;
    use tauri_plugin_remy_id::client::{KeyringStore, TokenStore};

    let Some(proof) = app.state::<Option<Proof>>().inner() else {
        return Ok(());
    };
    let remy_id = app.remy_id();
    let settings = remy_id.settings();
    let store = KeyringStore::new(&settings.keychain_service, &settings.keychain_account);
    let token = store
        .load()?
        .and_then(|blob| serde_json::from_str::<serde_json::Value>(&blob).ok())
        .and_then(|v| v["refresh_token"].as_str().map(str::to_string))
        .unwrap_or_default();
    std::fs::write(
        proof.dir.join(format!("keychain-{}.txt", proof.phase)),
        token,
    )?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let proof = if cfg!(desktop) { proof_args() } else { None };
    let mut remy_id = tauri_plugin_remy_id::Builder::new();
    if let Some(proof) = &proof {
        let file = proof.dir.join("authorize-url.txt");
        remy_id = remy_id.open_url_with(move |url| {
            std::fs::write(&file, url.as_str()).map_err(|e| e.to_string())
        });
        // Only in the phase that proves it: the loopback phase's Apple button stays the page.
        #[cfg(desktop)]
        if proof.phase == "native-apple" {
            remy_id = remy_id.native_providers(std::sync::Arc::new(ProofApple {
                dir: proof.dir.clone(),
            }));
        }
    }
    tauri::Builder::default()
        .runtime(tauri_runtime_wry::Wry::default())
        // Deep links first: Remy ID's plugin listens to it for the redirect.
        .plugin(tauri_plugin_deep_link::init())
        .plugin(remy_id.build())
        .manage(proof)
        .invoke_handler(tauri::generate_handler![
            proof_phase,
            proof_report,
            sign_in_at_launch
        ])
        .setup(|_app| {
            #[cfg(desktop)]
            snapshot_keychain(_app)?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running the example app");
}
