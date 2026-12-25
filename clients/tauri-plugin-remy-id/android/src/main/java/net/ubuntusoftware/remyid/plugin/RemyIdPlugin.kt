package net.ubuntusoftware.remyid.plugin

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.activity.result.ActivityResult
import androidx.browser.auth.AuthTabIntent
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.security.GeneralSecurityException
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

// Android's sign-in sheet and session store for tauri-plugin-remy-id. Only the plugin's Rust calls
// these (no permission grants them to the page); Rust keeps the PKCE verifier and every token.

@InvokeArg
class AuthSessionArgs {
  lateinit var url: String
  lateinit var callbackScheme: String
  var callbackUrl: String? = null
  var ephemeral: Boolean = false
}

@InvokeArg
class StoreArgs {
  lateinit var key: String
  var value: String? = null
}

@TauriPlugin
class RemyIdPlugin(private val activity: Activity) : Plugin(activity) {
  private var pendingSession: Invoke? = null
  private var pendingScheme: String? = null
  private var pendingCallbackUri: Uri? = null
  private val main = Handler(Looper.getMainLooper())

  /** The system sign-in sheet (RFC 8252): Remy ID's /oauth2/authorize, never the app's webview.
   *  An Auth Tab where the browser has it (Chrome 137+) returns the redirect as its result.
   *  Elsewhere a Custom Tab opens instead: the redirect comes back through the app's intent filter
   *  (onNewIntent), and closing the tab reports cancelled. */
  @Command
  fun authSession(invoke: Invoke) {
    val args = invoke.parseArgs(AuthSessionArgs::class.java)
    pendingSession?.reject("remy-id: replaced by a newer sign-in", "cancelled")
    pendingSession = invoke
    pendingScheme = args.callbackScheme
    val callbackUri = args.callbackUrl?.let { Uri.parse(it) }
    pendingCallbackUri = callbackUri
    val tab = AuthTabIntent.Builder().setEphemeralBrowsingEnabled(args.ephemeral).build()
    tab.intent.data = Uri.parse(args.url)
    if (args.callbackScheme.equals("https", ignoreCase = true) && callbackUri?.host != null) {
      tab.intent.putExtra(AuthTabIntent.EXTRA_HTTPS_REDIRECT_HOST, callbackUri.host)
      tab.intent.putExtra(AuthTabIntent.EXTRA_HTTPS_REDIRECT_PATH, callbackUri.path ?: "/")
    } else {
      tab.intent.putExtra(AuthTabIntent.EXTRA_REDIRECT_SCHEME, args.callbackScheme)
    }
    try {
      startActivityForResult(invoke, tab.intent, "authTabResult")
    } catch (e: ActivityNotFoundException) {
      if (pendingSession === invoke) {
        pendingSession = null
        pendingScheme = null
        pendingCallbackUri = null
      }
      invoke.reject(e.message ?: "remy-id: no browser available for sign-in", "no_browser")
    }
  }

  @ActivityCallback
  fun authTabResult(invoke: Invoke, result: ActivityResult) {
    if (pendingSession !== invoke) return // answered already (onNewIntent, or a newer sign-in)
    val uri = result.data?.data
    if (result.resultCode == Activity.RESULT_OK && uri != null) {
      pendingSession = null
      pendingScheme = null
      pendingCallbackUri = null
      invoke.resolve(JSObject().put("url", uri.toString()))
      return
    }
    // A Custom Tab closes when the redirect brings the app back, and Android may report that
    // before it hands the redirect to onNewIntent: give the redirect a moment to win.
    main.postDelayed({
      if (pendingSession === invoke) {
        pendingSession = null
        pendingScheme = null
        pendingCallbackUri = null
        invoke.reject("remy-id: sign-in cancelled", "cancelled")
      }
    }, 500)
  }

  override fun onNewIntent(intent: Intent) {
    val data = intent.data ?: return
    val invoke = pendingSession ?: return
    if (data.scheme != pendingScheme) return
    val expected = pendingCallbackUri
    if (expected != null) {
      if (!expected.host.isNullOrEmpty() && data.host != expected.host) return
      if (!expected.path.isNullOrEmpty() && data.path != expected.path) return
    }
    pendingSession = null
    pendingScheme = null
    pendingCallbackUri = null
    invoke.resolve(JSObject().put("url", data.toString()))
  }

  // --- the session store: app-private preferences, sealed with an Android Keystore key ---------

  private val prefs by lazy { activity.getSharedPreferences("remy-id", Context.MODE_PRIVATE) }

  /** AES-256-GCM, generated in and never leaving the Android Keystore. */
  private fun secretKey(): SecretKey {
    val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    (keyStore.getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
    generator.init(
      KeyGenParameterSpec.Builder(
          KEY_ALIAS,
          KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(256)
        .build(),
    )
    return generator.generateKey()
  }

  @Command
  fun storeSave(invoke: Invoke) {
    val args = invoke.parseArgs(StoreArgs::class.java)
    val value = args.value ?: return invoke.reject("remy-id: nothing to store", "bad_request")
    try {
      val cipher = Cipher.getInstance(TRANSFORMATION)
      cipher.init(Cipher.ENCRYPT_MODE, secretKey())
      cipher.updateAAD(args.key.toByteArray(Charsets.UTF_8))
      val sealed = cipher.iv + cipher.doFinal(value.toByteArray(Charsets.UTF_8))
      // commit, not apply: a rotated refresh token must be on disk before it is used.
      if (!prefs.edit().putString(args.key, Base64.encodeToString(sealed, Base64.NO_WRAP)).commit()) {
        return invoke.reject("remy-id: could not write the session", "store_failed")
      }
      invoke.resolve(JSObject())
    } catch (e: GeneralSecurityException) {
      invoke.reject(e.message ?: "remy-id: could not seal the session", "store_failed")
    }
  }

  @Command
  fun storeLoad(invoke: Invoke) {
    val args = invoke.parseArgs(StoreArgs::class.java)
    val stored = prefs.getString(args.key, null) ?: return invoke.resolve(JSObject())
    try {
      val sealed = Base64.decode(stored, Base64.NO_WRAP)
      val cipher = Cipher.getInstance(TRANSFORMATION)
      cipher.init(
        Cipher.DECRYPT_MODE,
        secretKey(),
        GCMParameterSpec(128, sealed.copyOfRange(0, IV_BYTES)),
      )
      cipher.updateAAD(args.key.toByteArray(Charsets.UTF_8))
      val plain = cipher.doFinal(sealed.copyOfRange(IV_BYTES, sealed.size))
      invoke.resolve(JSObject().put("value", String(plain, Charsets.UTF_8)))
    } catch (e: Exception) {
      // Unreadable (a backup restored to another device: the key stayed on the old one), so
      // there is no session: drop it, and the person signs in again.
      prefs.edit().remove(args.key).commit()
      invoke.resolve(JSObject())
    }
  }

  @Command
  fun storeDelete(invoke: Invoke) {
    val args = invoke.parseArgs(StoreArgs::class.java)
    prefs.edit().remove(args.key).commit()
    invoke.resolve(JSObject())
  }

  private companion object {
    const val KEY_ALIAS = "remy-id-session"
    const val TRANSFORMATION = "AES/GCM/NoPadding"
    const val IV_BYTES = 12
  }
}
