import AuthenticationServices
import Tauri
import UIKit
import WebKit

// The two system sign-in UIs iOS has, for tauri-plugin-remy-id. Only the plugin's Rust calls them
// (no permission grants them to the page); Rust keeps the PKCE verifier, the raw nonce and every
// token. AuthenticationServices only: no third-party SDK.

struct AuthSessionArgs: Decodable {
  let url: String
  let callbackScheme: String
  let callbackUrl: String?
  let ephemeral: Bool
}

struct AuthSessionResult: Encodable {
  let url: String
}

struct AppleArgs: Decodable {
  /// Hex SHA-256 of the raw nonce. Apple puts it in the identity token's `nonce` as is; Remy ID
  /// gets the raw nonce from Rust and checks the two match.
  let nonceHash: String
}

struct AppleResult: Encodable {
  let authorizationCode: String
  let identityToken: String
  let user: String
  let email: String?
  let givenName: String?
  let familyName: String?
}

final class Anchor: NSObject, ASWebAuthenticationPresentationContextProviding,
  ASAuthorizationControllerPresentationContextProviding
{
  let window: UIWindow
  init(window: UIWindow) { self.window = window }
  func presentationAnchor(for _: ASWebAuthenticationSession) -> ASPresentationAnchor { window }
  func presentationAnchor(for _: ASAuthorizationController) -> ASPresentationAnchor { window }
}

final class AppleDelegate: NSObject, ASAuthorizationControllerDelegate {
  let invoke: Invoke
  var done: (() -> Void)?
  init(invoke: Invoke) { self.invoke = invoke }

  func authorizationController(
    controller _: ASAuthorizationController,
    didCompleteWithAuthorization authorization: ASAuthorization
  ) {
    defer { done?() }
    guard let credential = authorization.credential as? ASAuthorizationAppleIDCredential,
      let code = credential.authorizationCode.flatMap({ String(data: $0, encoding: .utf8) }),
      let token = credential.identityToken.flatMap({ String(data: $0, encoding: .utf8) })
    else {
      invoke.reject("remy-id: Apple gave no code or identity token", code: "apple_incomplete")
      return
    }
    // Name and email arrive only the first time a person signs in to this app.
    invoke.resolve(
      AppleResult(
        authorizationCode: code, identityToken: token, user: credential.user,
        email: credential.email, givenName: credential.fullName?.givenName,
        familyName: credential.fullName?.familyName))
  }

  func authorizationController(
    controller _: ASAuthorizationController, didCompleteWithError error: Error
  ) {
    defer { done?() }
    let cancelled = (error as? ASAuthorizationError)?.code == .canceled
    invoke.reject(error.localizedDescription, code: cancelled ? "cancelled" : "apple_failed")
  }
}

class RemyIdPlugin: Plugin {
  // Strong references while a sheet is up: ARC would end the session otherwise.
  private var session: ASWebAuthenticationSession?
  private var controller: ASAuthorizationController?
  private var appleDelegate: AppleDelegate?
  private var anchor: Anchor?

  private func window() -> UIWindow? {
    manager.viewController?.view.window
      ?? UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }
      .first
  }

  /// The system sign-in sheet (RFC 8252): Remy ID's /oauth2/authorize, never the app's webview.
  /// The session catches its own callback, so no other app can take the redirect.
  @objc public func authSession(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(AuthSessionArgs.self)
    guard let url = URL(string: args.url) else {
      invoke.reject("remy-id: not a URL", code: "bad_request")
      return
    }
    DispatchQueue.main.async {
      guard let window = self.window() else {
        invoke.reject("remy-id: no window to show the sheet from", code: "no_window")
        return
      }
      if let previous = self.appleDelegate {
        previous.done = nil
        previous.invoke.reject("remy-id: replaced by a newer sign-in", code: "cancelled")
        self.appleDelegate = nil
        self.controller = nil
      }
      // A newer sign-in replaces one still showing; the old one reports cancelled.
      self.session?.cancel()
      var current: ASWebAuthenticationSession?
      let finish: (URL?, Error?) -> Void = { callback, error in
        if self.session === current { self.session = nil }
        if let callback {
          invoke.resolve(AuthSessionResult(url: callback.absoluteString))
        } else {
          let cancelled =
            (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin
          invoke.reject(
            error?.localizedDescription ?? "remy-id: no callback",
            code: cancelled ? "cancelled" : "failed")
        }
      }
      let session: ASWebAuthenticationSession
      if args.callbackScheme.lowercased() == "https" {
        guard #available(iOS 17.4, *),
          let callbackUrl = args.callbackUrl.flatMap(URL.init(string:)),
          let host = callbackUrl.host
        else {
          invoke.reject(
            "remy-id: HTTPS claimed redirects require iOS 17.4+ and a valid callback URL",
            code: "unsupported")
          return
        }
        session = ASWebAuthenticationSession(
          url: url, callback: .https(host: host, path: callbackUrl.path), completionHandler: finish)
      } else if #available(iOS 17.4, *) {
        session = ASWebAuthenticationSession(
          url: url, callback: .customScheme(args.callbackScheme), completionHandler: finish)
      } else {
        session = ASWebAuthenticationSession(
          url: url, callbackURLScheme: args.callbackScheme, completionHandler: finish)
      }
      current = session
      let anchor = Anchor(window: window)
      self.anchor = anchor
      session.presentationContextProvider = anchor
      session.prefersEphemeralWebBrowserSession = args.ephemeral
      self.session = session
      if !session.start() {
        self.session = nil
        invoke.reject("remy-id: the sign-in sheet did not start", code: "failed")
      }
    }
  }

  /// Native Sign in with Apple (the Face ID sheet). Returns the one-time code Remy ID redeems at
  /// Apple. Needs the Sign in with Apple entitlement (plugins.remy-id.nativeApple).
  @objc public func appleSignIn(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(AppleArgs.self)
    DispatchQueue.main.async {
      guard let window = self.window() else {
        invoke.reject("remy-id: no window to show the sheet from", code: "no_window")
        return
      }
      if let previous = self.appleDelegate {
        previous.done = nil
        previous.invoke.reject("remy-id: replaced by a newer sign-in", code: "cancelled")
        self.appleDelegate = nil
        self.controller = nil
      }
      let request = ASAuthorizationAppleIDProvider().createRequest()
      request.requestedScopes = [.fullName, .email]
      request.nonce = args.nonceHash
      let controller = ASAuthorizationController(authorizationRequests: [request])
      let delegate = AppleDelegate(invoke: invoke)
      delegate.done = { [weak self] in
        self?.controller = nil
        self?.appleDelegate = nil
      }
      let anchor = Anchor(window: window)
      self.anchor = anchor
      self.appleDelegate = delegate
      self.controller = controller
      controller.delegate = delegate
      controller.presentationContextProvider = anchor
      controller.performRequests()
    }
  }
}

@_cdecl("init_plugin_remy_id")
func initPlugin() -> Plugin {
  return RemyIdPlugin()
}
