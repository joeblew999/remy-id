import { defineHandler } from "void";
import { getSession } from "void/auth";
import type { MeResponse } from "../../contract";
import { isAdminEmail } from "../../lib/admin";
import type { RemyIdEnv } from "../../lib/admin";

export const GET = defineHandler(async (c) => {
  const session = getSession();
  if (!session?.user?.email) {
    const body: MeResponse = {
      signedIn: false,
      isAdmin: false,
      user: null,
    };
    return Response.json(body, {
      headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
    });
  }
  const env = c.env as unknown as RemyIdEnv;
  const admin = await isAdminEmail(session.user.email, env);
  const body: MeResponse = {
    signedIn: true,
    isAdmin: admin,
    user: {
      id: session.user.id,
      email: session.user.email,
      name: session.user.name ?? null,
      emailVerified: Boolean(session.user.emailVerified),
    },
  };
  return Response.json(body, {
    headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
});
