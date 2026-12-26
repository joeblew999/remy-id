import { defineHandler } from "void";
import { getAuth, readBinding } from "../auth";

export const GET = defineHandler((c) => {
  const auth = getAuth(c.env);
  return {
    ok: true,
    service: "remy-id-web",
    target: readBinding(c.env, "REMY_APP_TARGET") ?? "production",
    issuer: auth.issuer,
    audience: auth.audience,
  };
});
