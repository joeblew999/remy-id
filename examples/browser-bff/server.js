// A browser app with a backend for frontend (BFF), for Node.js: openid-client v6 on Hono.
// The backend signs people in with Remy ID and keeps every token. The browser gets the page, its
// script, and one opaque, httpOnly session cookie; its script calls only this backend.
// Sessions are kept in memory, so they end when the app restarts. Use a real session store (a
// database, Redis) for anything beyond trying it out.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import {
  ClientSecretBasic,
  ResponseBodyError,
  WWWAuthenticateChallengeError,
  allowInsecureRequests,
  authorizationCodeGrant,
  buildAuthorizationUrl,
  buildEndSessionUrl,
  calculatePKCECodeChallenge,
  discovery,
  fetchProtectedResource,
  fetchUserInfo,
  randomNonce,
  randomPKCECodeVerifier,
  randomState,
  refreshTokenGrant,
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
const REDIRECT_URI = new URL("/bff/callback", APP_URL).href;
const SCOPES = "openid profile email offline_access";
const COOKIE = "session";
/** Every call the page's script makes carries this header (see the check below). */
const CSRF_HEADER = "x-csrf";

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

// The browser's only credential: a random session id, signed, httpOnly (the page's script can't
// read it) and SameSite=Lax (a form or script on another site doesn't send it).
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

/** The tokens to keep from a token response; a refresh may leave the refresh token out. */
function keep(tokens, previous) {
  const seconds = tokens.expiresIn();
  return {
    accessToken: tokens.access_token,
    // Refreshed a little early; with no expiry given, when the resource refuses it.
    expiresAt: seconds === undefined ? Infinity : Date.now() + (seconds - 30) * 1000,
    refreshToken: tokens.refresh_token ?? previous?.refreshToken,
  };
}

/**
 * Calls a protected resource for the person with their access token, which the backend refreshes
 * when it has expired, or once when the resource refuses it. Null when the session is over.
 */
async function onBehalfOf(session, url) {
  const call = async () => {
    try {
      return await fetchProtectedResource(config, session.tokens.accessToken, url, "GET");
    } catch (error) {
      if (error instanceof WWWAuthenticateChallengeError && error.status === 401) {
        return null;
      }
      throw error;
    }
  };
  if (Date.now() >= session.tokens.expiresAt && !(await refresh(session))) {
    return null;
  }
  const first = await call();
  if (first && first.status !== 401) {
    return first;
  }
  if (!(await refresh(session))) {
    return null;
  }
  return (await call()) ?? new Response(null, { status: 401 });
}

/**
 * Refreshes the access token. False when Remy ID no longer accepts the refresh token (revoked,
 * expired, or the person signed out everywhere): the session is over.
 */
async function refresh(session) {
  if (!session.tokens.refreshToken) {
    return false;
  }
  try {
    const tokens = await refreshTokenGrant(config, session.tokens.refreshToken);
    session.tokens = keep(tokens, session.tokens);
    return true;
  } catch (error) {
    if (error instanceof ResponseBodyError) {
      return false;
    }
    throw error;
  }
}

const PAGE = readFileSync(join(import.meta.dirname, "public", "index.html"), "utf8");
const SCRIPT = readFileSync(join(import.meta.dirname, "public", "app.js"), "utf8");

const app = new Hono();

// The page may run only its own script and talk only to its own backend.
app.use("*", async (c, next) => {
  await next();
  c.header(
    "content-security-policy",
    "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  );
  c.header("x-content-type-options", "nosniff");
  c.header("referrer-policy", "no-referrer");
});

app.get("/", (c) => c.html(PAGE));
app.get("/app.js", (c) => c.body(SCRIPT, 200, { "content-type": "text/javascript" }));

// The backend's own calls. Sign-in and its callback are navigations, so they can't carry a header;
// they change nothing until Remy ID answers, and the state, PKCE and nonce tie the answer to this
// browser. Every other call must carry `X-CSRF: 1`: a link or form on another site can't add a
// header, and a script on another site can't send one here without a CORS preflight, which this
// backend never approves.
const NAVIGATIONS = new Set(["/bff/login", "/bff/callback"]);
app.use("/bff/*", async (c, next) => {
  c.header("cache-control", "no-store");
  if (!NAVIGATIONS.has(c.req.path) && c.req.header(CSRF_HEADER) !== "1") {
    return c.json({ error: "This call must come from the app's own page." }, 403);
  }
  return next();
});

// 1. Send the person to Remy ID, with PKCE (S256), a state and a nonce kept in their session.
app.get("/bff/login", async (c) => {
  if ((await sessionOf(c))?.person) {
    return c.redirect("/");
  }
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
// code verifier, the ID token and its nonce. The tokens stay in the backend's session.
app.get("/bff/callback", async (c) => {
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
    tokens: keep(tokens),
  });
  return c.redirect("/");
});

// The signed-in person as JSON, or 401: never a token.
app.get("/bff/me", async (c) => {
  const person = (await sessionOf(c))?.person;
  return person ? c.json(person) : c.json({ error: "Not signed in" }, 401);
});

// 3. A call the backend makes on the person's behalf, with their access token: here Remy ID's
// userinfo. An app's own API is called the same way.
app.get("/bff/api/userinfo", async (c) => {
  const session = await sessionOf(c);
  if (!session?.person) {
    return c.json({ error: "Not signed in" }, 401);
  }
  let response;
  try {
    response = await onBehalfOf(session, new URL(config.serverMetadata().userinfo_endpoint));
  } catch (error) {
    process.stderr.write(`The call on the person's behalf failed: ${error}\n`);
    return c.json({ error: "We couldn't reach Remy ID. Please try again." }, 502);
  }
  if (response === null) {
    await endSession(c);
    return c.json({ error: "Your session has ended. Please sign in again." }, 401);
  }
  if (!response.ok) {
    return c.json({ error: "We couldn't reach Remy ID. Please try again." }, 502);
  }
  return c.json(await response.json());
});

// 4. Sign-out: revoke the refresh token at Remy ID and forget the session. The page then sends the
// browser to Remy ID's sign-out with the app's client ID rather than the ID token, so no token
// reaches the browser even here; Remy ID asks the person to confirm.
app.post("/bff/logout", async (c) => {
  const session = await sessionOf(c);
  await endSession(c);
  if (!session?.person) {
    return c.json({ signedOut: true });
  }
  if (session.tokens.refreshToken) {
    await tokenRevocation(config, session.tokens.refreshToken, {
      token_type_hint: "refresh_token",
    });
  }
  const endSessionUrl = buildEndSessionUrl(config, {
    post_logout_redirect_uri: new URL("/", APP_URL).href,
  });
  return c.json({ signedOut: true, endSessionUrl: endSessionUrl.href });
});

// PORT when the app runs behind a proxy; otherwise the port in APP_URL.
const port = Number(process.env.PORT || APP_URL.port || 3000);
serve({ fetch: app.fetch, port }, () => {
  process.stdout.write(`Listening on port ${port}, at ${APP_URL.origin}\n`);
});
