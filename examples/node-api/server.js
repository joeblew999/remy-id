// An API that checks Remy ID access tokens itself, with jose, on plain node:http.
// The app's clients ask Remy ID for its resource (`resource=api://<app id>`) when people sign in;
// their access tokens are then signed JWTs (RFC 9068) this API verifies without calling Remy ID.
import { createServer } from "node:http";
import { createRemoteJWKSet, jwtVerify } from "jose";

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) {
    process.stderr.write(`Set ${name} before starting the API (see README.md).\n`);
    process.exit(1);
  }
  return value;
}

// The issuer is the Remy ID's address followed by /api/auth, exactly.
const ISSUER = required("REMY_ID_ISSUER").replace(/\/$/, "");
// api://<your app id>
const RESOURCE = required("REMY_ID_RESOURCE");
const PORT = Number(process.env.PORT || 4000);

// One key set for the whole process: jose caches the keys and fetches them again when a token
// names a key it doesn't have yet (Remy ID changes its signing key every 90 days).
const keys = createRemoteJWKSet(new URL(`${ISSUER}/jwks`));

/** The person and app behind a request's bearer token, or null when it doesn't verify. */
async function callerOf(request) {
  const bearer = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
  if (!bearer) {
    return null;
  }
  try {
    const { payload } = await jwtVerify(bearer, keys, {
      issuer: ISSUER,
      audience: RESOURCE,
      // An ID token must never pass as an access token.
      typ: "at+jwt",
      algorithms: ["EdDSA"],
      clockTolerance: 60,
    });
    return {
      sub: payload.sub,
      clientId: payload.client_id,
      scope: String(payload.scope ?? "")
        .split(" ")
        .filter(Boolean),
    };
  } catch {
    return null;
  }
}

function send(response, status, body, headers = {}) {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(body));
}

async function handle(request, response) {
  const { pathname } = new URL(request.url ?? "/", "http://localhost");
  if (request.method !== "GET" || pathname !== "/me") {
    send(response, 404, { error: "Not found" });
    return;
  }
  const caller = await callerOf(request);
  if (!caller) {
    send(
      response,
      401,
      { error: "A valid access token is required" },
      {
        "www-authenticate": 'Bearer error="invalid_token"',
      },
    );
    return;
  }
  send(response, 200, caller);
}

const server = createServer((request, response) => {
  handle(request, response).catch((/** @type {unknown} */ error) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    send(response, 500, { error: "Something went wrong" });
  });
});

server.listen(PORT, () => {
  process.stdout.write(`Listening on port ${PORT}\n`);
});
