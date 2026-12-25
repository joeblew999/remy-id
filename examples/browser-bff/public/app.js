// The page's script. It calls only its own backend, always with `X-CSRF: 1`, and never sees a
// token: the browser's only credential is the httpOnly session cookie, which it can't read.
const status = document.querySelector("#status");
const signedOut = document.querySelector("#signed-out");
const signedIn = document.querySelector("#signed-in");
const profile = document.querySelector("#profile");

function bff(path, init = {}) {
  return fetch(path, { ...init, headers: { "x-csrf": "1" }, credentials: "same-origin" });
}

async function show() {
  const response = await bff("/bff/me");
  if (response.status === 401) {
    status.textContent = "You are not signed in.";
    signedOut.hidden = false;
    return;
  }
  if (!response.ok) {
    throw new Error(`/bff/me answered ${response.status}`);
  }
  const person = await response.json();
  status.textContent = `Signed in as ${person.email ?? person.sub}.`;
  signedIn.hidden = false;
}

// The backend calls Remy ID's userinfo with the person's access token and passes on the answer.
async function showProfile() {
  const response = await bff("/bff/api/userinfo");
  if (response.status === 401) {
    location.reload();
    return;
  }
  if (!response.ok) {
    throw new Error(`/bff/api/userinfo answered ${response.status}`);
  }
  profile.textContent = JSON.stringify(await response.json(), null, 2);
}

// The backend revokes the refresh token and forgets the session; then Remy ID ends its own.
async function signOut() {
  const response = await bff("/bff/logout", { method: "POST" });
  const answer = response.ok ? await response.json() : {};
  location.assign(answer.endSessionUrl ?? "/");
}

document.querySelector("#load-profile").addEventListener("click", () => {
  showProfile().catch(() => {
    profile.textContent = "We couldn't get your profile. Please try again.";
  });
});

document.querySelector("#sign-out").addEventListener("click", () => {
  signOut().catch(() => {
    status.textContent = "We couldn't sign you out. Please try again.";
  });
});

show().catch(() => {
  status.textContent = "We couldn't reach the app. Please reload the page.";
});
