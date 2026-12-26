// One error screen, inside the site's layout (src/pages/_error.tsx, _not-found.tsx): a heading, a
// sentence, the ways back, and for an unexpected failure the reference to send an administrator.
import { useRouter } from "@void/react";
import { errorBody, errorTitle } from "../lib/shared/error-page";
import type { ErrorScreenKind } from "../lib/shared/error-page";
import { around, m } from "../lib/shared/i18n";
import { Button, buttonVariants } from "./ui/button";

export function ErrorScreen({ kind, reference }: { kind: ErrorScreenKind; reference?: string }) {
  const router = useRouter();
  const referenceLine = around((value) => m.error_reference({ reference: value }));
  const primary = buttonVariants({ size: "lg" });
  const secondary = buttonVariants({ variant: "outline", size: "lg" });

  return (
    <div className="mx-auto flex w-full max-w-md flex-col gap-6 sm:mt-4">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight text-balance">{errorTitle(kind)}</h1>
        <p className="text-sm leading-relaxed text-muted-foreground">{errorBody(kind)}</p>
      </header>

      <div className="flex flex-wrap gap-2">
        {kind === "sign_in" ? (
          <a href="/sign-in" className={primary}>
            {m.sign_in()}
          </a>
        ) : kind === "staff_only" ? (
          <a href="/account" className={primary}>
            {m.home_go_to_account()}
          </a>
        ) : kind === "failed" ? (
          <Button size="lg" onClick={() => void router.refresh()}>
            {m.try_again()}
          </Button>
        ) : (
          <a href="/" className={primary}>
            {m.go_home()}
          </a>
        )}
        {kind === "not_found" ? (
          <a href="/account" className={secondary}>
            {m.home_go_to_account()}
          </a>
        ) : (
          <a href="/" className={secondary}>
            {m.go_home()}
          </a>
        )}
      </div>

      {kind === "failed" && reference ? (
        <p className="text-xs leading-relaxed text-muted-foreground">
          {referenceLine[0]}
          <bdi dir="ltr" className="font-mono break-all text-foreground">
            {reference}
          </bdi>
          {referenceLine[1]}
        </p>
      ) : null}
    </div>
  );
}
