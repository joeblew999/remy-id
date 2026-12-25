import { auth } from "../../auth.js";

// The signed-in person as JSON, or 401.
export async function GET() {
  const person = (await auth())?.user;
  if (!person?.sub) {
    return Response.json({ error: "Not signed in" }, { status: 401 });
  }
  return Response.json({ sub: person.sub, email: person.email ?? null, name: person.name ?? null });
}
