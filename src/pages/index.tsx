import { useEffect, useState } from "react";
import { buttonVariants } from "../components/ui/button";
import type { MeResponse } from "../contract";

/** null until /api/me answers (and if it fails), so the page renders the signed-out action first. */
function useSignedIn(): boolean | null {
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  useEffect(() => {
    let active = true;
    fetch("/api/me", { headers: { accept: "application/json" } })
      .then(async (res) => {
        if (!res.ok) {
          return;
        }
        const me: MeResponse = await res.json();
        if (active) {
          setSignedIn(Boolean(me.signedIn));
        }
      })
      .catch(() => {
        // Keep the default "Sign in" action.
      });
    return () => {
      active = false;
    };
  }, []);
  return signedIn;
}

export default function HomePage() {
  const signedIn = useSignedIn();

  return (
    <div className="mx-auto flex w-full max-w-md flex-col gap-6 sm:mt-4">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight text-balance">
          One sign-in for every Remy app
        </h1>
        <p className="text-sm leading-relaxed text-muted-foreground">
          Use your Google account or a 6-digit email code. No passwords to remember, no separate
          accounts to manage.
        </p>
      </header>

      <div>
        {signedIn ? (
          <a href="/account" className={buttonVariants({ size: "lg" })}>
            Go to your account
          </a>
        ) : (
          <a href="/sign-in" className={buttonVariants({ size: "lg" })}>
            Sign in
          </a>
        )}
      </div>

      <p className="text-xs leading-relaxed text-muted-foreground">
        Identity only: apps receive your verified email, display name and account ID. Each app
        controls its own permissions.
      </p>
    </div>
  );
}
