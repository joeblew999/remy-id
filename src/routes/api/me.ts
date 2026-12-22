import { defineHandler } from "void";
import { getSession } from "void/auth";
import { isAdminEmail, type RemyIdEnv } from "../../lib/admin";

export const GET = defineHandler(async (c) => {
  const session = getSession();
  if (!session?.user?.email) {
    return Response.json({
      signedIn: false,
      isAdmin: false,
      user: null,
    });
  }
  const env = c.env as unknown as RemyIdEnv;
  const admin = await isAdminEmail(session.user.email, env);
  return Response.json({
    signedIn: true,
    isAdmin: admin,
    user: {
      id: session.user.id,
      email: session.user.email,
      name: session.user.name ?? null,
      emailVerified: Boolean(session.user.emailVerified),
    },
  });
});
