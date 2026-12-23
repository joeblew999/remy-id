import { Check } from "lucide-react";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Button } from "../components/ui/button";
import type { MeResponse } from "../contract";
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

const DEFAULT_SCOPES = ["openid", "profile", "email"];

/** Public, non-secret client fields from Better Auth's GET /oauth2/public-client. */
interface PublicClient {
  client_name?: string;
  client_uri?: string;
  tos_uri?: string;
  policy_uri?: string;
}

const noopSubscribe = () => () => {};

function useQueryParam(name: string): string | null {
  return useSyncExternalStore(
    noopSubscribe,
    () => new URLSearchParams(window.location.search).get(name)?.trim() || null,
    () => null,
  );
}

async function loadPublicClient(clientId: string): Promise<PublicClient | null> {
  const res = await fetch(
    `/api/auth/oauth2/public-client?client_id=${encodeURIComponent(clientId)}`,
    { headers: { accept: "application/json" } },
  );
  if (!res.ok) {
    return null;
  }
  const client: PublicClient = await res.json();
  return client;
}

async function loadSignedInEmail(): Promise<string | null> {
  const res = await fetch("/api/me", { headers: { accept: "application/json" } });
  if (!res.ok) {
    return null;
  }
  const me: MeResponse = await res.json();
  return me.user?.email ?? null;
}

/** Only http(s) URLs from client metadata are shown; anything else is dropped. */
function safeUrl(uri: string | undefined): URL | null {
  if (!uri) {
    return null;
  }
  try {
    const url = new URL(uri);
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

export default function ConsentPage() {
  const [busy, setBusy] = useState<"allow" | "deny" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [client, setClient] = useState<PublicClient | null>(null);
  const [accountEmail, setAccountEmail] = useState<string | null>(null);
  const clientId = useQueryParam("client_id");
  const rawScope = useQueryParam("scope");

  const scopes = useMemo(() => {
    const parsed = (rawScope ?? "")
      .split(/\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    return parsed.length > 0 ? parsed : DEFAULT_SCOPES;
  }, [rawScope]);

  useEffect(() => {
    let active = true;
    if (clientId) {
      void loadPublicClient(clientId)
        .then((found) => {
          if (active) {
            setClient(found);
          }
        })
        .catch(() => {
          // Fall back to the client_id below.
        });
    }
    void loadSignedInEmail()
      .then((email) => {
        if (active) {
          setAccountEmail(email);
        }
      })
      .catch(() => {
        // The account line is informational only.
      });
    return () => {
      active = false;
    };
  }, [clientId]);

  const appName =
    client?.client_name?.trim() ||
    (clientId ? (KNOWN_APPS[clientId] ?? clientId) : "this Remy app");
  const appHost = safeUrl(client?.client_uri)?.host ?? null;
  const policyUrl = safeUrl(client?.policy_uri)?.href ?? null;
  const termsUrl = safeUrl(client?.tos_uri)?.href ?? null;

  async function decide(accept: boolean) {
    setBusy(accept ? "allow" : "deny");
    setError(null);
    const res = await authClient.oauth2.consent({ accept });
    setBusy(null);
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
    <div className="mx-auto flex w-full max-w-md flex-col gap-6 sm:mt-4 sm:rounded-xl sm:border sm:border-border sm:bg-card sm:p-8 sm:shadow-xs">
      <header className="flex flex-col gap-1.5">
        <h1 className="text-2xl font-semibold tracking-tight text-balance break-words">
          Allow {appName} to use your Remy ID?
        </h1>
        {appHost ? <p className="text-sm text-muted-foreground">{appHost}</p> : null}
        {accountEmail ? (
          <p className="text-sm text-muted-foreground">
            Signed in as{" "}
            <span className="font-medium break-all text-foreground">{accountEmail}</span>
          </p>
        ) : null}
      </header>

      {error ? (
        <p
          role="alert"
          className="rounded-md border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-800"
        >
          {error}
        </p>
      ) : null}

      <section className="flex flex-col gap-3" aria-labelledby="consent-scopes">
        <h2 id="consent-scopes" className="text-sm text-muted-foreground">
          It will be able to:
        </h2>
        <ul className="flex flex-col gap-3">
          {scopes.map((scope) => {
            const info = SCOPE_LABELS[scope] ?? {
              title: scope,
              desc: "Basic identity scope requested by this application.",
            };
            return (
              <li key={scope} className="flex items-start gap-3">
                <Check className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <div className="flex flex-col gap-0.5">
                  <p className="text-sm font-medium">{info.title}</p>
                  <p className="text-xs text-muted-foreground">{info.desc}</p>
                </div>
              </li>
            );
          })}
        </ul>
      </section>

      <div className="flex flex-col gap-3">
        <div className="grid gap-2 sm:grid-cols-2">
          <Button
            size="lg"
            className="w-full"
            disabled={busy !== null}
            onClick={() => void decide(true)}
          >
            {busy === "allow" ? "Continuing..." : "Allow access"}
          </Button>
          <Button
            variant="outline"
            size="lg"
            className="w-full"
            disabled={busy !== null}
            onClick={() => void decide(false)}
          >
            {busy === "deny" ? "Denying..." : "Deny"}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          You can disconnect it later from your Remy ID account.
          {policyUrl ? (
            <>
              {" "}
              <a
                href={policyUrl}
                target="_blank"
                rel="noreferrer"
                className="underline underline-offset-4 hover:text-foreground"
              >
                Privacy policy
              </a>
            </>
          ) : null}
          {policyUrl && termsUrl ? " · " : termsUrl ? " " : null}
          {termsUrl ? (
            <a
              href={termsUrl}
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-4 hover:text-foreground"
            >
              Terms
            </a>
          ) : null}
        </p>
      </div>
    </div>
  );
}
