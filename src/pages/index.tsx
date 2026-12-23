import { useEffect, useState } from "react";
import { buttonVariants } from "../components/ui/button";
import { m } from "../lib/i18n";
import { loadViewer } from "../lib/viewer";

/** null until account.me answers (and if it fails), so the page renders the signed-out action first. */
function useSignedIn(): boolean | null {
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  useEffect(() => {
    let active = true;
    loadViewer()
      .then((me) => {
        if (active) {
          setSignedIn(me.signedIn);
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
        <h1 className="text-3xl font-semibold tracking-tight text-balance">{m.home_title()}</h1>
        <p className="text-sm leading-relaxed text-muted-foreground">{m.home_intro()}</p>
      </header>

      <div>
        {signedIn ? (
          <a href="/account" className={buttonVariants({ size: "lg" })}>
            {m.home_go_to_account()}
          </a>
        ) : (
          <a href="/sign-in" className={buttonVariants({ size: "lg" })}>
            {m.sign_in()}
          </a>
        )}
      </div>

      <p className="text-xs leading-relaxed text-muted-foreground">{m.home_identity_only()}</p>
    </div>
  );
}
