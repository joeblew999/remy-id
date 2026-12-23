// The example's page. Its Remy ID part is two lines: hand Tauri's invoke to the package, then call
// it. (A real app imports `invoke` from "@tauri-apps/api/core"; the example has no bundler
// dependencies, so it takes the same function from `withGlobalTauri`.)
import type { InvokeArgs, User } from "../../../js/src/index";
import { RemyIdError, createRemyId, isSignedOut } from "../../../js/src/index";

interface Step {
  step: string;
  pass: boolean;
  detail: string;
}

interface ProofReport {
  phase: string;
  ok: boolean;
  steps: Array<Step>;
}

/** Tauri's invoke, for the plugin's commands and the example's own two (proof mode). */
type TauriInvoke = <T>(cmd: string, args?: InvokeArgs | { report: ProofReport }) => Promise<T>;

declare global {
  interface Window {
    __TAURI__: { core: { invoke: TauriInvoke } };
  }
}

const { invoke } = window.__TAURI__.core;
const remyId = createRemyId(invoke);

const logEl = document.querySelector<HTMLPreElement>("#log");
const statusEl = document.querySelector<HTMLParagraphElement>("#status");

function log(line: string) {
  if (logEl) {
    logEl.textContent += `${line}\n`;
  }
}

function describe(user: User | null): string {
  return user ? `Signed in as ${user.email ?? user.sub} (sub ${user.sub})` : "Signed out";
}

function short(token: string): string {
  return `${token.slice(0, 8)}… (${token.length} chars)`;
}

async function show() {
  try {
    const user = await remyId.currentUser();
    if (statusEl) {
      statusEl.textContent = describe(user);
    }
  } catch (error) {
    if (statusEl) {
      statusEl.textContent = `Could not check the session: ${RemyIdError.from(error).message}`;
    }
  }
}

function button(id: string, action: () => Promise<string>) {
  document.querySelector(`#${id}`)?.addEventListener("click", () => {
    action()
      .then(log)
      .catch((error: unknown) => {
        const e = RemyIdError.from(error);
        log(`${id}: ${e.code}: ${e.message}`);
      })
      .finally(() => void show());
  });
}

button("sign-in", async () => describe(await remyId.signIn()));
button("sign-in-apple", async () => describe(await remyId.signIn({ provider: "apple" })));
button("sign-in-google", async () => describe(await remyId.signIn({ provider: "google" })));
// "Use another account": a fresh sign-in (prompt=login), on phones without the browser's cookies.
button("another-account", async () => describe(await remyId.signIn({ prompt: "login" })));
button("sign-in-loopback", async () => describe(await remyId.signIn({ via: "loopback" })));
button("cancel", async () => `cancelled: ${await remyId.cancelSignIn()}`);
button("token", async () => `access token ${short(await remyId.accessToken())}`);
button(
  "refresh",
  async () => `refreshed: ${short(await remyId.accessToken({ forceRefresh: true }))}`,
);
button("sign-out", async () => `signed out (revoked: ${(await remyId.signOut()).revoked})`);

// --- proof mode (`bun run client:prove`) -------------------------------------------------------

async function attempt<T>(run: () => Promise<T>): Promise<T | RemyIdError> {
  try {
    return await run();
  } catch (error) {
    return RemyIdError.from(error);
  }
}

async function runPhase(
  phase: string,
  check: (step: string, pass: boolean, detail?: string) => void,
) {
  if (phase === "sign-in") {
    const user = await remyId.signIn({ via: "deepLink" });
    check("signIn via deep link returns the person", user.sub.length > 0, describe(user));
    const again = await remyId.currentUser();
    check("currentUser is the same person", again?.sub === user.sub);
    const first = await remyId.accessToken();
    const second = await remyId.accessToken();
    check("accessToken comes from memory while fresh", first === second, short(first));
    const refreshed = await remyId.accessToken({ forceRefresh: true });
    check("forceRefresh refreshes (new access token, refresh token rotated)", refreshed !== first);
  } else if (phase === "restore") {
    const user = await remyId.currentUser();
    check(
      "after a restart currentUser restores the session from the Keychain",
      user !== null,
      describe(user),
    );
    const token = await attempt(() => remyId.accessToken());
    check("accessToken after the restore", typeof token === "string");
  } else if (phase === "replayed") {
    const user = await remyId.currentUser();
    check(
      "after Remy ID revoked the token family, currentUser is null",
      user === null,
      describe(user),
    );
    const token = await attempt(() => remyId.accessToken());
    check("accessToken rejects with signed_out", isSignedOut(token));
  } else if (phase === "loopback") {
    // The Apple button on desktop: Remy ID's page (idp_hint=apple) in the browser, via loopback.
    const user = await remyId.signIn({ via: "loopback", provider: "apple" });
    check("signIn via loopback returns the person", user.sub.length > 0, describe(user));
    const token = await attempt(() => remyId.accessToken());
    check("accessToken", typeof token === "string");
    const out = await remyId.signOut();
    check("signOut revokes at Remy ID", out.revoked);
    const after = await attempt(() => remyId.accessToken());
    check("after signOut accessToken rejects with signed_out", isSignedOut(after));
    check("after signOut currentUser is null", (await remyId.currentUser()) === null);
  } else if (phase === "native-apple") {
    // iPhone's path on a Mac: Apple's own sheet (played by the proof with the fake Apple), then
    // Remy ID's token-exchange grant. Refresh and sign-out are the same as any session.
    const user = await remyId.signIn({ provider: "apple" });
    check(
      "signIn with the native Apple sheet returns the person",
      user.sub.length > 0,
      describe(user),
    );
    const first = await remyId.accessToken();
    const refreshed = await remyId.accessToken({ forceRefresh: true });
    check("forceRefresh refreshes the exchanged session", refreshed !== first, short(refreshed));
    const out = await remyId.signOut();
    check("signOut revokes at Remy ID", out.revoked);
    check("after signOut currentUser is null", (await remyId.currentUser()) === null);
  } else {
    check(`known phase ${phase}`, false);
  }
}

async function proof(phase: string) {
  const steps: Array<Step> = [];
  const check = (step: string, pass: boolean, detail = "") => {
    steps.push({ step, pass, detail });
    log(`${pass ? "PASS" : "FAIL"} ${step}${detail ? `  (${detail})` : ""}`);
  };
  try {
    await runPhase(phase, check);
  } catch (error) {
    const e = RemyIdError.from(error);
    check("phase finished without an error", false, `${e.code}: ${e.message}`);
  }
  await invoke("proof_report", { report: { phase, ok: steps.every((s) => s.pass), steps } });
}

void show();
void invoke<string | null>("proof_phase").then((phase) => (phase ? proof(phase) : undefined));
void invoke<boolean>("sign_in_at_launch").then((yes) => {
  if (yes) {
    document.querySelector<HTMLButtonElement>("#another-account")?.click();
  }
});
