import { buttonVariants } from "../components/ui/button";
import { m } from "../lib/shared/i18n";
import type { Props } from "./index.server";

export default function HomePage({ signedIn }: Props) {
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

      <a
        href="/docs"
        className="self-start text-xs text-muted-foreground underline underline-offset-4"
      >
        {m.home_developers()}
      </a>
    </div>
  );
}
