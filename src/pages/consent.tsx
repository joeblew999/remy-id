import { Check } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "../components/ui/button";
import { Card } from "../components/ui/card";
import { authClient } from "../lib/auth-client";

const KNOWN_APPS: Record<string, string> = {
  "remy-workforce": "Remy Workforce",
  "remy-remotion": "Remy Remotion",
  "remy-social": "Remy Social",
  "remy-sport": "Remy Sport",
};

const SCOPE_LABELS: Record<string, { title: string; desc: string }> = {
  openid: {
    title: "Account ID",
    desc: "Verify that you are the same person each time you sign in.",
  },
  profile: {
    title: "Display name",
    desc: "Read your basic profile name.",
  },
  email: {
    title: "Verified email address",
    desc: "Read your email address and whether it has been verified.",
  },
  offline_access: {
    title: "Stay signed in",
    desc: "Refresh your session automatically without asking for a new code.",
  },
};

export default function ConsentPage() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [appName, setAppName] = useState("This Remy app");
  const [scopes, setScopes] = useState<Array<string>>(["openid", "profile", "email"]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const clientId = params.get("client_id")?.trim();
    if (clientId) {
      setAppName(KNOWN_APPS[clientId] ?? clientId);
    }
    const rawScope = params.get("scope")?.trim();
    if (rawScope) {
      const parsed = rawScope
        .split(/\s+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (parsed.length > 0) {
        setScopes(parsed);
      }
    }
  }, []);

  async function decide(accept: boolean) {
    setBusy(true);
    setError(null);
    const res = await authClient.oauth2.consent({ accept });
    setBusy(false);
    if (res.error) {
      setError(res.error.message ?? "Could not record your choice.");
      return;
    }
    if (res.data?.redirect) {
      const target =
        "uri" in res.data && typeof res.data.uri === "string"
          ? res.data.uri
          : "url" in res.data && typeof res.data.url === "string"
            ? res.data.url
            : null;
      if (target) {
        window.location.assign(target);
      }
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-md flex-col gap-6">
      <header className="flex flex-col gap-2">
        <span className="inline-flex items-center gap-2 text-[11.5px] font-semibold uppercase tracking-wider text-muted-foreground">
          <span className="h-1.5 w-1.5 rounded-full bg-primary" />
          Authorize access
        </span>
        <h1 className="font-serif text-4xl font-normal leading-tight">{appName}</h1>
        <p className="text-sm text-foreground/80">
          {appName} is requesting permission to verify your identity with Remy ID.
        </p>
      </header>

      <Card className="divide-y divide-border" aria-label="Requested permissions">
        {scopes.map((scope) => {
          const info = SCOPE_LABELS[scope] ?? {
            title: scope,
            desc: "Basic identity scope requested by this application.",
          };
          return (
            <div key={scope} className="flex items-start gap-3 p-4">
              <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-sm bg-secondary text-primary">
                <Check className="h-3.5 w-3.5" />
              </span>
              <div className="space-y-0.5">
                <p className="text-sm font-semibold">{info.title}</p>
                <p className="text-xs text-muted-foreground">{info.desc}</p>
              </div>
            </div>
          );
        })}
      </Card>

      <div className="flex flex-wrap items-center gap-3">
        <Button size="lg" disabled={busy} onClick={() => void decide(true)}>
          {busy ? "Continuing..." : "Allow access"}
        </Button>
        <Button variant="outline" size="lg" disabled={busy} onClick={() => void decide(false)}>
          Deny
        </Button>
      </div>

      {error ? (
        <p
          role="alert"
          className="rounded-sm border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-800"
        >
          {error}
        </p>
      ) : null}
    </div>
  );
}
