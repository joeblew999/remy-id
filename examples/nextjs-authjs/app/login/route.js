import { NextResponse } from "next/server";
import { signIn } from "../../auth.js";

// Sends the person to Remy ID. Auth.js makes the PKCE code verifier, the state and the nonce, and
// keeps them in short-lived cookies until Remy ID sends the person back to its callback, where it
// checks all three, the `iss` Remy ID adds to the redirect, and the ID token.
export async function GET() {
  const url = await signIn("remy-id", { redirect: false, redirectTo: "/" });
  return NextResponse.redirect(url, 302);
}
