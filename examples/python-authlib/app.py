"""Sign people in to a web app with Remy ID: Authlib on Flask.

The app keeps signed-in people's tokens in memory, so they end when it restarts. Use a real
session store (a database, Redis) for anything beyond trying it out.
"""

import os
import secrets
from urllib.parse import urlencode, urlsplit

import requests
from authlib.integrations.base_client import OAuthError
from authlib.integrations.flask_client import OAuth
from flask import Flask, jsonify, redirect, session
from markupsafe import escape


def required(name):
    value = os.environ.get(name, "").strip()
    if not value:
        raise SystemExit(f"Set {name} before starting the app (see README.md).")
    return value


# The issuer is the Remy ID's address followed by /api/auth, exactly.
ISSUER = required("REMY_ID_ISSUER").rstrip("/")
CLIENT_ID = required("REMY_ID_CLIENT_ID")
CLIENT_SECRET = required("REMY_ID_CLIENT_SECRET")
APP_URL = (os.environ.get("APP_URL", "").strip() or "http://localhost:3000").rstrip("/")
REDIRECT_URI = APP_URL + "/callback"

app = Flask(__name__)
app.secret_key = required("SESSION_SECRET")
app.config.update(
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE="Lax",
    SESSION_COOKIE_SECURE=APP_URL.startswith("https:"),
)

oauth = OAuth(app)
remy_id = oauth.register(
    name="remy_id",
    server_metadata_url=ISSUER + "/.well-known/openid-configuration",
    client_id=CLIENT_ID,
    client_secret=CLIENT_SECRET,
    client_kwargs={
        "scope": "openid profile email offline_access",
        "code_challenge_method": "S256",
        # HTTP Basic, Authlib's default and the only way Remy ID accepts a client secret.
        "token_endpoint_auth_method": "client_secret_basic",
    },
)

# Signed-in people's tokens, by a random key kept in their signed session cookie: the browser
# never holds a token.
TOKENS = {}


@app.get("/")
def home():
    person = session.get("person")
    if person:
        who = escape(person.get("email") or person["sub"])
        body = f'<p>Signed in as {who}.</p><p><a href="/logout">Sign out</a></p>'
    else:
        body = '<p>You are not signed in.</p><p><a href="/login">Sign in with Remy ID</a></p>'
    return f"<!doctype html><title>Remy ID example</title>{body}"


@app.get("/me")
def me():
    person = session.get("person")
    if not person:
        return jsonify(error="Not signed in"), 401
    return jsonify(person)


@app.get("/login")
def login():
    # Authlib keeps the state, the nonce and the PKCE code verifier in the session.
    session.clear()
    return remy_id.authorize_redirect(REDIRECT_URI)


@app.get("/callback")
def callback():
    try:
        # Checks the state, sends the code verifier, and checks the ID token and its nonce.
        token = remy_id.authorize_access_token()
    except OAuthError as error:
        app.logger.warning("Sign-in failed: %s", error)
        return "We couldn't complete the sign-in. Please try again.", 400
    sub = token["userinfo"]["sub"]  # from the ID token
    # The email address and name come from userinfo, not from the ID token.
    profile = remy_id.userinfo(token=token)
    if profile.get("sub") != sub:
        return "We couldn't complete the sign-in. Please try again.", 400
    key = secrets.token_urlsafe(32)
    TOKENS[key] = {
        "refresh_token": token.get("refresh_token"),
        "id_token": token.get("id_token"),
    }
    session.clear()
    session["tokens"] = key
    session["person"] = {
        "sub": sub,
        "email": profile.get("email") if profile.get("email_verified") else None,
        "name": profile.get("name") or None,
    }
    return redirect("/")


@app.get("/logout")
def logout():
    person = session.get("person")
    tokens = TOKENS.pop(session.get("tokens", ""), None) or {}
    session.clear()
    if not person:
        return redirect("/")
    metadata = remy_id.load_server_metadata()
    # Revoke the refresh token at Remy ID, then end the Remy ID session too (optional).
    if tokens.get("refresh_token"):
        requests.post(
            metadata["revocation_endpoint"],
            data={"token": tokens["refresh_token"], "token_type_hint": "refresh_token"},
            auth=(CLIENT_ID, CLIENT_SECRET),
            timeout=10,
        ).raise_for_status()
    params = {"post_logout_redirect_uri": APP_URL + "/"}
    if tokens.get("id_token"):
        params["id_token_hint"] = tokens["id_token"]
    return redirect(metadata["end_session_endpoint"] + "?" + urlencode(params))


if __name__ == "__main__":
    # PORT when the app runs behind a proxy; otherwise the port in APP_URL.
    port = int(os.environ.get("PORT") or urlsplit(APP_URL).port or 3000)
    app.run(host="localhost", port=port)
