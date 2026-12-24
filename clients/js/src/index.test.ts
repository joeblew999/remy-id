// `bun run client:test` (bun test). The plugin's behaviour is tested in Rust; this checks the
// command names, argument shapes and error mapping the page relies on.
import { describe, expect, it } from "bun:test";
import type { Invoke, InvokeArgs, SignOutResult, User } from "./index";
import { REMY_ID_ERROR_CODES, RemyIdError, createRemyId, isSignedOut } from "./index";

type Answer = User | SignOutResult | string | boolean | null;

interface Call {
  cmd: string;
  args?: InvokeArgs;
}

function fake(answer: (cmd: string) => Answer) {
  const calls: Array<Call> = [];
  const invoke: Invoke = async <T>(cmd: string, args?: InvokeArgs): Promise<T> => {
    calls.push({ cmd, args });
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a fake of Tauri's invoke, whose caller names T
    return answer(cmd) as T;
  };
  return { invoke, calls };
}

function failing(thrown: Error | string | { code: string; message: string }) {
  // Tauri rejects with the plugin's serialized { code, message }, not an Error.
  return fake(() => {
    throw thrown;
  }).invoke;
}

const user: User = {
  sub: "user-1",
  email: "admin@remy-id.test",
  emailVerified: true,
  name: "Admin",
  picture: null,
  locale: null,
};

const answers = new Map<string, Answer>([
  ["plugin:remy-id|sign_in", user],
  ["plugin:remy-id|cancel_sign_in", false],
  ["plugin:remy-id|current_user", null],
  ["plugin:remy-id|access_token", "token"],
  ["plugin:remy-id|sign_out", { revoked: true }],
]);

describe("createRemyId", () => {
  it("calls the plugin's commands with their argument names", async () => {
    const { invoke, calls } = fake((cmd) => answers.get(cmd) ?? null);
    const remyId = createRemyId(invoke);
    expect(await remyId.signIn({ via: "loopback", loginHint: "a@b.c" })).toEqual(user);
    expect(await remyId.signIn()).toEqual(user);
    expect(await remyId.cancelSignIn()).toBe(false);
    expect(await remyId.currentUser()).toBeNull();
    expect(await remyId.accessToken({ forceRefresh: true })).toBe("token");
    expect(await remyId.accessToken()).toBe("token");
    expect(await remyId.signOut()).toEqual({ revoked: true });
    expect(await remyId.signIn({ provider: "apple" })).toEqual(user);
    expect(calls).toEqual([
      { cmd: "plugin:remy-id|sign_in", args: { options: { via: "loopback", loginHint: "a@b.c" } } },
      { cmd: "plugin:remy-id|sign_in", args: { options: {} } },
      { cmd: "plugin:remy-id|cancel_sign_in", args: undefined },
      { cmd: "plugin:remy-id|current_user", args: undefined },
      { cmd: "plugin:remy-id|access_token", args: { options: { forceRefresh: true } } },
      { cmd: "plugin:remy-id|access_token", args: { options: {} } },
      { cmd: "plugin:remy-id|sign_out", args: undefined },
      { cmd: "plugin:remy-id|sign_in", args: { options: { provider: "apple" } } },
    ]);
  });

  it("hands the page isNew from a sign-in that created the Remy ID", async () => {
    const created: User = { ...user, isNew: true };
    const remyId = createRemyId(fake(() => created).invoke);
    const signedIn = await remyId.signIn({ provider: "google" });
    expect(signedIn.isNew).toBe(true);
    expect(user.isNew).toBeUndefined();
  });

  it("turns the plugin's { code, message } into a RemyIdError", async () => {
    const invoke = failing({ code: "signed_out", message: "signed out: nobody is signed in" });
    const error = await createRemyId(invoke)
      .accessToken()
      .catch((error_: unknown) => error_);
    expect(error).toBeInstanceOf(RemyIdError);
    expect(error).toMatchObject({ code: "signed_out", message: "signed out: nobody is signed in" });
    expect(isSignedOut(error)).toBe(true);
  });

  it("maps anything else to code unknown", async () => {
    for (const thrown of [
      "remy-id.sign_in not allowed by ACL",
      new Error("boom"),
      { code: "something_new", message: "later" },
    ]) {
      const error = await createRemyId(failing(thrown))
        .signIn()
        .catch((error_: unknown) => error_);
      expect(error).toBeInstanceOf(RemyIdError);
      expect(error).toMatchObject({ code: "unknown" });
      expect(isSignedOut(error)).toBe(false);
    }
  });

  it("knows every code the Rust client sends", () => {
    // remy-id-client/src/error.rs `Error::code`: keep the two lists the same.
    const rust: Array<string> = [
      "access_token",
      "authorization",
      "browser",
      "cancelled",
      "config",
      "discovery",
      "id_token",
      "issuer_mismatch",
      "network",
      "signed_out",
      "state_mismatch",
      "storage",
      "token",
      "unsupported",
      "userinfo",
    ];
    const ours: ReadonlyArray<string> = REMY_ID_ERROR_CODES;
    expect(ours.toSorted()).toEqual(rust.toSorted());
  });
});
