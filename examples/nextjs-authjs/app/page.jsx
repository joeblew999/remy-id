import { auth } from "../auth.js";

export default async function Home() {
  const person = (await auth())?.user;
  if (!person) {
    return (
      <main>
        <p>You are not signed in.</p>
        <p>
          <a href="/login">Sign in with Remy ID</a>
        </p>
      </main>
    );
  }
  return (
    <main>
      <p>Signed in as {person.email ?? person.sub}.</p>
      <form method="post" action="/logout">
        <button type="submit">Sign out</button>
      </form>
    </main>
  );
}
