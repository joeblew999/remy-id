// Sign people in to a web app with Remy ID: openid-client v6 on Hono, for Node.js.
// The app keeps its sessions in memory, so they end when it restarts. Use a real session store
// (a database, Redis) for anything beyond trying it out.
import { randomBytes } from "node:crypto";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import {
  ClientSecretBasic,
  allowInsecureRequests,
  authorizationCodeGrant,
  buildAuthorizationUrl,
  buildEndSessionUrl,
  calculatePKCECodeChallenge,
  discovery,
  fetchUserInfo,
  randomNonce,
  randomPKCECodeVerifier,
  randomState,
  tokenRevocation,
} from "openid-client";

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) {
    process.stderr.write(`Set ${name} before starting the app (see README.md).\n`);
    process.exit(1);
  }
  return value;
}

// The issuer is the Remy ID's address followed by /api/auth, exactly.
const ISSUER = new URL(required("REMY_ID_ISSUER"));
const CLIENT_ID = required("REMY_ID_CLIENT_ID");
const CLIENT_SECRET = required("REMY_ID_CLIENT_SECRET");
const SESSION_SECRET = required("SESSION_SECRET");
const APP_URL = new URL(process.env.APP_URL?.trim() || "http://localhost:3000");
const REDIRECT_URI = new URL("/callback", APP_URL).href;
const SCOPES = "openid profile email offline_access";
const COOKIE = "session";

// Remy ID authenticates apps with HTTP Basic (client_secret_basic) only. An http issuer is a Remy ID
// running on your own machine for development: only then does the app allow plain http.
const config = await discovery(
  ISSUER,
  CLIENT_ID,
  undefined,
  ClientSecretBasic(CLIENT_SECRET),
  ISSUER.protocol === "http:" ? { execute: [allowInsecureRequests] } : undefined,
);

/** Sessions by their random id: the sign-in in progress, then the signed-in person and tokens. */
const sessions = new Map();

async function sessionOf(c) {
  const id = await getSignedCookie(c, SESSION_SECRET, COOKIE);
  return id ? sessions.get(id) : undefined;
}

async function startSession(c, data) {
  const id = randomBytes(32).toString("base64url");
  sessions.set(id, data);
  await setSignedCookie(c, COOKIE, id, SESSION_SECRET, {
    path: "/",
    httpOnly: true,
    sameSite: "Lax",
    secure: APP_URL.protocol === "https:",
    maxAge: 60 * 60 * 24,
  });
}

async function endSession(c) {
  const id = await getSignedCookie(c, SESSION_SECRET, COOKIE);
  if (id) {
    sessions.delete(id);
  }
  deleteCookie(c, COOKIE, { path: "/" });
}

function escapeHtml(value) {
  return String(value).replaceAll(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch],
  );
}

const app = new Hono();

app.get("/", async (c) => {
  const person = (await sessionOf(c))?.person;
  const body = person
    ? `<p>Signed in as ${escapeHtml(person.email ?? person.sub)}.</p><p><a href="/logout">Sign out</a></p>`
    : `<p>You are not signed in.</p><p><a href="/login">Sign in with Remy ID</a></p>`;
  return c.html(`<!doctype html><title>Remy ID example</title>${body}`);
});

app.get("/me", async (c) => {
  const person = (await sessionOf(c))?.person;
  return person ? c.json(person) : c.json({ error: "Not signed in" }, 401);
});

// 1. Send the person to Remy ID, with PKCE (S256), a state and a nonce kept in their session.
app.get("/login", async (c) => {
  const verifier = randomPKCECodeVerifier();
  const state = randomState();
  const nonce = randomNonce();
  await startSession(c, { signIn: { verifier, state, nonce } });
  const url = buildAuthorizationUrl(config, {
    redirect_uri: REDIRECT_URI,
    scope: SCOPES,
    code_challenge: await calculatePKCECodeChallenge(verifier),
    code_challenge_method: "S256",
    state,
    nonce,
  });
  return c.redirect(url.href);
});

// 2. Remy ID sends the person back here. openid-client checks the state, the issuer (`iss`), the
// code verifier, the ID token and its nonce.
app.get("/callback", async (c) => {
  const signIn = (await sessionOf(c))?.signIn;
  if (!signIn) {
    return c.text("This sign-in has expired. Please start again.", 400);
  }
  const currentUrl = new URL(new URL(c.req.url).search, REDIRECT_URI);
  let tokens;
  try {
    tokens = await authorizationCodeGrant(config, currentUrl, {
      pkceCodeVerifier: signIn.verifier,
      expectedState: signIn.state,
      expectedNonce: signIn.nonce,
    });
  } catch (error) {
    process.stderr.write(`Sign-in failed: ${error}\n`);
    return c.text("We couldn't complete the sign-in. Please try again.", 400);
  }
  const { sub } = tokens.claims();
  // The email address and name come from userinfo, not from the ID token.
  const profile = await fetchUserInfo(config, tokens.access_token, sub);
  await endSession(c);
  await startSession(c, {
    person: {
      sub,
      email: profile.email_verified ? profile.email : null,
      name: profile.name || null,
    },
    refreshToken: tokens.refresh_token,
    idToken: tokens.id_token,
  });
  return c.redirect("/");
});

// 3. Sign-out: revoke the refresh token at Remy ID, forget the session, then end the Remy ID
// session too (optional) and come back to the app's address.
app.get("/logout", async (c) => {
  const session = await sessionOf(c);
  await endSession(c);
  if (!session?.person) {
    return c.redirect("/");
  }
  if (session.refreshToken) {
    await tokenRevocation(config, session.refreshToken, {
      token_type_hint: "refresh_token",
    });
  }
  const endSessionUrl = buildEndSessionUrl(config, {
    id_token_hint: session.idToken,
    post_logout_redirect_uri: new URL("/", APP_URL).href,
  });
  return c.redirect(endSessionUrl.href);
});

// PORT when the app runs behind a proxy; otherwise the port in APP_URL.
const port = Number(process.env.PORT || APP_URL.port || 3000);
serve({ fetch: app.fetch, port }, () => {
  process.stdout.write(`Listening on port ${port}, at ${APP_URL.origin}\n`);
});
