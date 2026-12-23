import { Mail, ShieldCheck } from "lucide-react";
import { buttonVariants } from "../components/ui/button";
import { Card } from "../components/ui/card";

export default function HomePage() {
  return (
    <div className="mx-auto flex w-full max-w-md flex-col gap-6">
      <header className="flex flex-col gap-2.5">
        <span className="inline-flex items-center gap-2 text-[11.5px] font-semibold uppercase tracking-wider text-muted-foreground">
          <span className="h-1.5 w-1.5 rounded-full bg-primary" />
          Single sign-on
        </span>
        <h1 className="font-serif text-4xl font-normal leading-tight sm:text-5xl">
          One sign-in for every Remy app
        </h1>
        <p className="text-sm leading-relaxed text-foreground/80">
          Use your Google account or a 6-digit email code. No passwords to remember, no separate
          accounts to manage.
        </p>
      </header>

      <div className="flex flex-wrap items-center gap-3">
        <a href="/sign-in" className={buttonVariants({ size: "lg" })}>
          Sign in
        </a>
        <a href="/account" className={buttonVariants({ variant: "outline", size: "lg" })}>
          View account
        </a>
      </div>

      <Card className="divide-y divide-border" aria-label="How it works">
        <div className="flex items-start gap-3 p-4">
          <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-sm bg-secondary text-primary">
            <Mail className="h-3.5 w-3.5" />
          </span>
          <div className="space-y-0.5">
            <p className="text-sm font-semibold">Google or 6-digit email code</p>
            <p className="text-xs text-muted-foreground">
              Pick Continue with Google, or enter your email to get a one-time code.
            </p>
          </div>
        </div>
        <div className="flex items-start gap-3 p-4">
          <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-sm bg-secondary text-primary">
            <ShieldCheck className="h-3.5 w-3.5" />
          </span>
          <div className="space-y-0.5">
            <p className="text-sm font-semibold">Identity only</p>
            <p className="text-xs text-muted-foreground">
              Shares only your verified email, display name, and account ID. Each app controls its
              own permissions.
            </p>
          </div>
        </div>
      </Card>
    </div>
  );
}
