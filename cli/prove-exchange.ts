// `bun run prove:exchange`: the token-exchange grant end to end against a LOCAL Remy ID (default
// http://localhost:5174), over HTTP, with the fake Apple (cli/fake-providers.ts) standing in for the
// iPhone's Sign in with Apple sheet. Everything goes through the contract (signed CLI client), like
// `bun run setup app`. Anything but localhost is refused.
//
//  1. apps.add a placeholder app (bundle id net.ubuntusoftware.remyid.proof), plus a plain native
//     client without the grant.
//  2. Native Apple sign-in: code → Remy ID tokens; refresh; revoke.
//  3. Refusals: replay, wrong and missing nonce, another app's code, an unknown client, a client
//     without the grant, a disabled identity, a staff-only app.
//  4. Cleanup: the person is deleted (Apple is told to revoke), the clients disabled, the app
//     removed (apps.remove), the plain client deleted, the fakes' registration removed.
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { TOKEN_EXCHANGE_GRANT } from "../src/lib/clients";
import { APPLE_CODE_TOKEN_TYPE } from "../src/lib/token-exchange";
import { adminRpc } from "./_lib";
import { startFakeProviders } from "./fake-providers";

const arg = (name: string) => {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : undefined;
};
const origin = (arg("url") ?? "http://localhost:5174").replace(/\/$/, "");
if (!["localhost", "127.0.0.1"].includes(new URL(origin).hostname)) {
  process.stderr.write(`Refusing ${origin}: this proof adds and removes apps; run it locally.\n`);
  process.exit(2);
}
const APP_ID = "remy-id-proof";
const CLIENT_ID = "remy-id-proof-app";
const BUNDLE = "net.ubuntusoftware.remyid.proof";
const OTHER_BUNDLE = "net.ubuntusoftware.remyid.other";
const PLAIN_CLIENT = "remy-id-proof-plain";
const SUB = `001234.proof${randomBytes(6).toString("hex")}.0001`;
const EMAIL = `proof-${randomBytes(4).toString("hex")}@privaterelay.appleid.com`;
const SCOPE = "openid profile email offline_access";
// Better Auth allows 30 requests a minute per address on /oauth2/token; this proof sends about 20.
// Run it again after a minute.

const TokensSchema = z.object({
  access_token: z.string(),
  refresh_token: z.string().optional(),
  id_token: z.string().optional(),
  issued_token_type: z.string().optional(),
});
const ErrorSchema = z.object({ error: z.string(), error_description: z.string().optional() });
const DiscoverySchema = z.object({
  token_endpoint: z.string(),
  revocation_endpoint: z.string(),
  grant_types_supported: z.array(z.string()),
});

let failures = 0;
function check(pass: boolean, step: string, detail = "") {
  process.stdout.write(`${pass ? "ok  " : "FAIL"} ${step}${detail ? `  (${detail})` : ""}\n`);
  if (!pass) {
    failures++;
  }
  return pass;
}

const rawNonce = () => randomBytes(32).toString("base64url");
const sha256hex = (value: string) => createHash("sha256").update(value).digest("hex");

async function main() {
  const rpc = adminRpc(origin);
  const discovery = DiscoverySchema.parse(
    await (await fetch(`${origin}/.well-known/openid-configuration`)).json(),
  );
  check(
    discovery.grant_types_supported.includes(TOKEN_EXCHANGE_GRANT),
    "discovery lists the token-exchange grant",
  );
  const fakes = await startFakeProviders({ origin });
  process.stdout.write(`→ ${origin}, fake Apple and Google at ${fakes.url}\n`);

  const post = async (form: Record<string, string>) => {
    const res = await fetch(discovery.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form),
    });
    return { status: res.status, body: z.json().parse(await res.json().catch(() => null)) };
  };
  const exchange = (code: string, nonce: string | null, clientId = CLIENT_ID) =>
    post({
      grant_type: TOKEN_EXCHANGE_GRANT,
      client_id: clientId,
      scope: SCOPE,
      subject_token: code,
      subject_token_type: APPLE_CODE_TOKEN_TYPE,
      ...(nonce === null ? null : { nonce }),
      name: "Proof Person",
    });
  const refused = (
    answer: { status: number; body: unknown },
    error: string,
    step: string,
    description?: string,
  ) => {
    const parsed = ErrorSchema.safeParse(answer.body);
    const got = parsed.success
      ? `${parsed.data.error}: ${parsed.data.error_description ?? ""}`
      : "";
    check(
      answer.status >= 400 &&
        parsed.success &&
        parsed.data.error === error &&
        (!description || (parsed.data.error_description ?? "").includes(description)),
      step,
      `HTTP ${answer.status} ${got}`,
    );
  };
  const signIn = (nonce = rawNonce()) =>
    exchange(
      fakes.appleCode({ bundleId: BUNDLE, nonceHash: sha256hex(nonce), sub: SUB, email: EMAIL }),
      nonce,
    );

  try {
    // 1. The app, and a native client without the grant.
    await rpc.apps.remove({ id: APP_ID }).catch(() => undefined);
    const added = await rpc.apps.add({
      id: APP_ID,
      name: "Remy ID proof (token exchange)",
      native: { ios: { bundleId: BUNDLE, apple: true }, desktop: { loopback: true } },
    });
    check(
      added.app.grantTypes.includes(TOKEN_EXCHANGE_GRANT),
      `apps.add ${APP_ID}: client ${CLIENT_ID} has the grant`,
    );
    await rpc.clients
      .update({ clientId: PLAIN_CLIENT, disabled: true })
      .then(() => rpc.clients.delete({ clientId: PLAIN_CLIENT }))
      .catch(() => undefined);
    await rpc.clients.register({
      clientId: PLAIN_CLIENT,
      name: "Remy ID proof (no grant)",
      applicationType: "native",
      redirectUris: ["http://127.0.0.1/callback"],
    });

    // 2. Sign in, refresh, revoke.
    const first = await signIn();
    const tokens = TokensSchema.safeParse(first.body);
    check(
      first.status === 200 && tokens.success && Boolean(tokens.data.refresh_token),
      "native Apple code → Remy ID access, refresh and id tokens",
      `HTTP ${first.status}`,
    );
    if (tokens.success && tokens.data.refresh_token) {
      const refreshed = await post({
        grant_type: "refresh_token",
        client_id: CLIENT_ID,
        refresh_token: tokens.data.refresh_token,
      });
      const next = TokensSchema.safeParse(refreshed.body);
      check(refreshed.status === 200 && next.success, "the refresh token refreshes");
      if (next.success && next.data.refresh_token) {
        const revoked = await fetch(discovery.revocation_endpoint, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            token: next.data.refresh_token,
            token_type_hint: "refresh_token",
            client_id: CLIENT_ID,
          }),
        });
        check(revoked.status === 200, "sign-out revokes the refresh token");
        const after = await post({
          grant_type: "refresh_token",
          client_id: CLIENT_ID,
          refresh_token: next.data.refresh_token,
        });
        refused(after, "invalid_grant", "a revoked refresh token is refused");
      }
    }

    // 3. Refusals.
    const nonce = rawNonce();
    const code = fakes.appleCode({
      bundleId: BUNDLE,
      nonceHash: sha256hex(nonce),
      sub: SUB,
      email: EMAIL,
    });
    check((await exchange(code, nonce)).status === 200, "a second sign-in works");
    refused(await exchange(code, nonce), "invalid_grant", "replaying a code is refused");
    const again = fakes.appleCode({
      bundleId: BUNDLE,
      nonceHash: sha256hex(nonce),
      sub: SUB,
      email: EMAIL,
    });
    refused(
      await exchange(again, nonce),
      "invalid_grant",
      "a new code for the same person and nonce is refused (one use)",
      "already used",
    );
    const bound = rawNonce();
    refused(
      await exchange(
        fakes.appleCode({ bundleId: BUNDLE, nonceHash: sha256hex(bound), sub: SUB, email: EMAIL }),
        rawNonce(),
      ),
      "invalid_grant",
      "a nonce other than the one Apple bound is refused",
      "nonce",
    );
    refused(
      await exchange(fakes.appleCode({ bundleId: BUNDLE, nonceHash: sha256hex(bound) }), null),
      "invalid_request",
      "a missing nonce is refused",
    );
    refused(
      await exchange(
        fakes.appleCode({ bundleId: OTHER_BUNDLE, nonceHash: sha256hex(bound) }),
        bound,
      ),
      "invalid_grant",
      "another app's Apple code is refused",
    );
    const unknown = await exchange("x", rawNonce(), "no-such-client");
    check(
      unknown.status >= 400,
      "an unknown client is refused",
      `HTTP ${unknown.status} ${ErrorSchema.safeParse(unknown.body).data?.error ?? ""}`,
    );
    refused(
      await exchange("x", rawNonce(), PLAIN_CLIENT),
      "unauthorized_client",
      "a native client without the grant is refused",
    );

    const { users } = await rpc.users.list({ search: EMAIL });
    const person = users.find((u) => u.email === EMAIL);
    check(Boolean(person), `the person exists (${EMAIL})`);
    if (person) {
      await rpc.users.disable({ userId: person.id, reason: "prove:exchange" });
      refused(
        await signIn(),
        "invalid_grant",
        "a disabled identity is refused",
        "account_disabled",
      );
      await rpc.users.enable({ userId: person.id });
    }
    await rpc.clients.update({ clientId: CLIENT_ID, staffOnly: true });
    refused(await signIn(), "access_denied", "a staff-only app refuses a non-staff person");
    await rpc.clients.update({ clientId: CLIENT_ID, staffOnly: false });
    check((await signIn()).status === 200, "the person signs in again once the app is open");

    // 4. Deleting the person tells Apple to revoke what Remy ID holds.
    if (person) {
      await rpc.users.disable({ userId: person.id, reason: "prove:exchange cleanup" });
      const deleted = await rpc.users.delete({ userId: person.id });
      const apple = deleted.providers.find((p) => p.provider === "apple");
      check(
        apple?.ok === true,
        "deleting the person revokes their Apple tokens",
        apple?.error ?? "",
      );
      // Remy ID keeps the latest Apple refresh token per app (apple_grant); revoking it ends the
      // person's Sign in with Apple authorization for the app at Apple.
      const latest = [...fakes.apple.tokens.values()]
        .filter((t) => t.kind === "refresh_token" && t.sub === SUB && t.clientId === BUNDLE)
        .at(-1);
      check(latest?.revoked === true, "the fake Apple revoked the person's latest refresh token");
    }
  } finally {
    await rpc.clients.update({ clientId: CLIENT_ID, disabled: true }).catch(() => undefined);
    const removed = await rpc.apps.remove({ id: APP_ID }).then(
      (r) => r,
      (error: unknown) => error,
    );
    check(
      typeof removed === "object" && removed !== null && "ok" in removed,
      `apps.remove ${APP_ID}`,
    );
    await rpc.clients
      .update({ clientId: PLAIN_CLIENT, disabled: true })
      .then(() => rpc.clients.delete({ clientId: PLAIN_CLIENT }))
      .catch(() => undefined);
    await fakes.stop();
  }
  process.stdout.write(failures === 0 ? "\nALL PASS\n" : `\n${failures} FAILED\n`);
  process.exit(failures === 0 ? 0 : 1);
}

await main();
