import { getToken } from "next-auth/jwt";
import { NextResponse } from "next/server";
import { remyId, signOut } from "../../auth.js";

// Sign-out is a POST from the app's own page. A form on another site fails the Origin check (and
// the session cookie is SameSite=Lax, so it would not be sent with it anyway).
export async function POST(request) {
  const app = new URL(process.env.AUTH_URL);
  if (request.headers.get("origin") !== app.origin) {
    return new Response(
      "We couldn't sign you out from this page. Please use the app's own Sign out button.",
      { status: 403 },
    );
  }
  // The ID token, read before Auth.js forgets the session: Remy ID's sign-out uses it to know which
  // session to end.
  const token = await getToken({
    req: request,
    secret: process.env.AUTH_SECRET,
    secureCookie: app.protocol === "https:",
  });
  // Auth.js's own sign-out: it clears its session cookie, and events.signOut (auth.js) revokes the
  // refresh token at Remy ID.
  await signOut({ redirect: false });
  const home = new URL("/", app);
  if (typeof token?.idToken !== "string") {
    return NextResponse.redirect(home, 303);
  }
  // Then end the Remy ID session too (optional) and come back to the app's address.
  const endSession = new URL((await remyId()).end_session_endpoint);
  endSession.searchParams.set("id_token_hint", token.idToken);
  endSession.searchParams.set("post_logout_redirect_uri", home.href);
  return NextResponse.redirect(endSession, 303);
}
