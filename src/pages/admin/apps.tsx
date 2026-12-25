// /admin/apps: the "add app" item (plans/mobile-sign-in.md), one Remy app at a time, through the
// typed oRPC client (apps.list / check / add / remove), the same procedures as `bun run setup app`
// and the MCP tools. An app is its Remy ID clients plus its phone identities (iPhone bundle id with
// native Sign in with Apple, Android package, desktop loopback); the grants and redirect URIs are
// derived, never typed in. Adding answers with the tauri.conf.json block and the console steps
// left; removing (after its clients are disabled on /admin/clients) answers with the undo steps.
// App ids are not final yet: placeholders, changed with remove + add.
import { Plus, SearchCheck, Trash2 } from "lucide-react";
import type { FormEvent } from "react";
import { useState } from "react";
import {
  EmptyState,
  ListCard,
  RefreshButton,
  SummaryLine,
  fieldClass,
  metaLine,
  usePageRefresh,
  useWhen,
} from "../../components/AdminKit";
import { AdminLayout } from "../../components/AdminLayout";
import { ConfirmAction } from "../../components/ConfirmAction";
import { FeedbackNotice, InlineNotice, useFeedback } from "../../components/Notice";
import { CopyField, StepList } from "../../components/SetupSteps";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Card } from "../../components/ui/card";
import type { SetupStep } from "../../contract/steps";
import {
  FIRST_PARTY_EFFECT,
  FIRST_PARTY_LABEL,
  adminArea,
  capabilityLabel,
} from "../../lib/admin-catalog";
import { rpc } from "../../lib/rpc-client";
import { rpcErrorMessage } from "../../lib/rpc-errors";
import { cn } from "../../lib/utils";
import { can } from "../../lib/viewer";
import type { Props } from "./apps.server";

const AREA = adminArea("apps");

type AppList = Awaited<ReturnType<typeof rpc.apps.list>>["apps"];
type AppItem = AppList[number];
type AppCheck = Awaited<ReturnType<typeof rpc.apps.check>>;

const CHECK_TEXT: Record<AppCheck["checks"][number]["status"], string> = {
  ok: "text-emerald-700",
  warn: "text-amber-700",
  missing: "text-red-700",
};

/** What the last add or remove left to do outside Remy ID. */
interface Outcome {
  appId: string;
  title: string;
  steps: Array<SetupStep>;
  tauriConf: string | null;
  /** The app's resource: its API checks it as the access token's `aud`. */
  resource: string | null;
  webClientSecret: string | null;
}

function platformsLine(app: AppItem): string {
  return (
    metaLine([
      app.ios ? `iPhone ${app.ios.bundleId}${app.ios.apple ? " · Sign in with Apple" : ""}` : null,
      app.android ? `Android ${app.android.packageName}` : null,
      app.desktop ? `Desktop${app.desktop.loopback ? " · loopback" : ""}` : null,
    ]) || "No platforms added yet"
  );
}

function AddAppForm({
  onAdded,
  onCancel,
}: {
  onAdded: (o: Outcome) => void;
  onCancel: () => void;
}) {
  const feedback = useFeedback();
  const [busy, setBusy] = useState(false);
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [bundleId, setBundleId] = useState("");
  const [apple, setApple] = useState(true);
  const [packageName, setPackageName] = useState("");
  const [loopback, setLoopback] = useState(true);
  const [firstParty, setFirstParty] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    try {
      const result = await rpc.apps.add({
        id: id.trim(),
        name: name.trim(),
        native: {
          ...(bundleId.trim() ? { ios: { bundleId: bundleId.trim(), apple } } : null),
          ...(packageName.trim() ? { android: { packageName: packageName.trim() } } : null),
          desktop: { loopback },
        },
        firstParty,
      });
      onAdded({
        appId: result.app.id,
        title: `${result.app.name} ${result.outcome === "created" ? "added" : "updated"}`,
        steps: result.steps,
        tauriConf: result.config.tauriConf,
        resource: result.config.resource,
        webClientSecret: result.webClientSecret,
      });
    } catch (error_) {
      feedback.error("add", rpcErrorMessage(error_));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="p-4 sm:p-5">
      <form onSubmit={(e) => void submit(e)} className="space-y-4">
        <h2 className="text-base font-semibold tracking-tight">{capabilityLabel("apps.add")}</h2>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label htmlFor="app-id" className="text-sm font-medium">
              App ID
            </label>
            <input
              id="app-id"
              className={cn(fieldClass, "font-mono")}
              required
              value={id}
              onChange={(e) => setId(e.target.value)}
              placeholder="remy-sport"
              aria-describedby="app-id-hint"
            />
            <p id="app-id-hint" className="text-xs text-muted-foreground">
              Lowercase letters, digits and hyphens. The app&apos;s OAuth client will be{" "}
              <code className="font-mono">{`${id || "<id>"}-app`}</code>.
            </p>
          </div>
          <div className="space-y-1.5">
            <label htmlFor="app-name" className="text-sm font-medium">
              Name
            </label>
            <input
              id="app-name"
              className={fieldClass}
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Remy Sport"
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="app-bundle" className="text-sm font-medium">
              iPhone bundle ID <span className="font-normal text-muted-foreground">(optional)</span>
            </label>
            <input
              id="app-bundle"
              className={cn(fieldClass, "font-mono")}
              value={bundleId}
              onChange={(e) => setBundleId(e.target.value)}
              placeholder="net.ubuntusoftware.remyid.example"
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="app-package" className="text-sm font-medium">
              Android package name{" "}
              <span className="font-normal text-muted-foreground">(optional)</span>
            </label>
            <input
              id="app-package"
              className={cn(fieldClass, "font-mono")}
              value={packageName}
              onChange={(e) => setPackageName(e.target.value)}
              placeholder="net.ubuntusoftware.remyid.example"
            />
          </div>
        </div>
        <div className="space-y-2">
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="h-4 w-4 accent-primary"
              checked={apple}
              disabled={!bundleId.trim()}
              onChange={(e) => setApple(e.target.checked)}
            />
            <span>
              Native Sign in with Apple on iPhone{" "}
              <span className="text-muted-foreground">(on by default; requires the bundle ID)</span>
            </span>
          </label>
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="h-4 w-4 accent-primary"
              checked={loopback}
              onChange={(e) => setLoopback(e.target.checked)}
            />
            <span>
              Allow the desktop app to sign in through http://127.0.0.1{" "}
              <span className="text-muted-foreground">(otherwise it uses the deep link only)</span>
            </span>
          </label>
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="h-4 w-4 accent-primary"
              checked={firstParty}
              onChange={(e) => setFirstParty(e.target.checked)}
            />
            <span>
              {FIRST_PARTY_LABEL}{" "}
              <span className="text-muted-foreground">({FIRST_PARTY_EFFECT})</span>
            </span>
          </label>
        </div>
        <p className="text-xs text-muted-foreground">
          App IDs are not final yet, so placeholders are fine. To change an ID later, remove the app
          and add it again. Register the app&apos;s web client on the OAuth clients page.
        </p>
        <FeedbackNotice feedback={feedback.at("add")} onDismiss={feedback.clear} />
        <div className="flex items-center gap-2">
          <Button type="submit" disabled={busy}>
            {busy ? "Adding…" : capabilityLabel("apps.add")}
          </Button>
          <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </form>
    </Card>
  );
}

function OutcomeCard({ outcome, onDismiss }: { outcome: Outcome; onDismiss: () => void }) {
  return (
    <Card className="space-y-4 p-4 sm:p-5">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-base font-semibold tracking-tight">{outcome.title}</h2>
        <Button variant="ghost" size="sm" onClick={onDismiss}>
          Done
        </Button>
      </div>
      {outcome.webClientSecret ? (
        <div className="space-y-1.5">
          <p className="text-xs text-amber-700">
            The web client&apos;s secret is shown only once. Add it to the app&apos;s Worker now.
          </p>
          <CopyField label="Client secret" value={outcome.webClientSecret} />
        </div>
      ) : null}
      {outcome.resource ? (
        <div className="space-y-1.5">
          <p className="text-xs text-muted-foreground">
            The app&apos;s API checks access tokens against Remy ID&apos;s JWKS, with this value as
            the <code className="font-mono">aud</code> claim (see clients/README.md):
          </p>
          <CopyField label="Resource" value={outcome.resource} />
        </div>
      ) : null}
      {outcome.tauriConf ? (
        <div className="space-y-1.5">
          <p className="text-xs text-muted-foreground">
            The plugins block for the app&apos;s <code className="font-mono">tauri.conf.json</code>{" "}
            (see clients/README.md):
          </p>
          <pre className="overflow-x-auto rounded-md border border-input bg-muted/40 p-3 font-mono text-xs">
            {outcome.tauriConf}
          </pre>
        </div>
      ) : null}
      {outcome.steps.length > 0 ? (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">Remaining steps outside Remy ID:</p>
          <StepList steps={outcome.steps} />
        </div>
      ) : null}
    </Card>
  );
}

export default function AdminAppsPage({ viewer, apps: data, loadError }: Props) {
  const feedback = useFeedback();
  const formatWhen = useWhen();
  const [adding, setAdding] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [checks, setChecks] = useState<Record<string, AppCheck>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const { refreshing, refresh, reload } = usePageRefresh();

  async function check(appId: string) {
    try {
      const result = await rpc.apps.check({ id: appId });
      setChecks((current) => ({ ...current, [appId]: result }));
    } catch (error_) {
      feedback.error(`app:${appId}`, rpcErrorMessage(error_));
    }
  }

  async function setFirstParty(app: AppItem, firstParty: boolean) {
    const at = `app:${app.id}`;
    setBusyId(`first-party:${app.id}`);
    try {
      const result = await rpc.apps.update({ id: app.id, firstParty });
      await reload();
      feedback.success(
        at,
        `${result.app.name} is ${result.app.firstParty ? "now" : "no longer"} marked as first party.`,
      );
    } catch (error_) {
      feedback.error(at, rpcErrorMessage(error_));
    } finally {
      setBusyId(null);
    }
  }

  async function remove(app: AppItem) {
    try {
      const result = await rpc.apps.remove({ id: app.id });
      const grants = result.appleGrants;
      setOutcome({
        appId: result.id,
        title: `${result.name} removed${grants.deleted ? ` · Apple tokens: ${grants.revoked} revoked${grants.failed ? `, ${grants.failed} to be retried for up to 24 hours` : ""}` : ""}`,
        steps: result.steps,
        tauriConf: null,
        resource: null,
        webClientSecret: null,
      });
      await reload();
    } catch (error_) {
      feedback.error(`app:${app.id}`, rpcErrorMessage(error_));
    }
  }

  const apps = data ?? [];
  const withProblems = apps.filter((app) => app.problems.length > 0).length;

  return (
    <AdminLayout
      current={AREA.page}
      title={AREA.title}
      description={AREA.description}
      actions={
        <>
          {can(viewer, "apps:write") && !adding ? (
            <Button size="sm" onClick={() => setAdding(true)}>
              <Plus className="h-4 w-4" />
              {capabilityLabel("apps.add")}
            </Button>
          ) : null}
          <RefreshButton onRefresh={refresh} refreshing={refreshing} />
        </>
      }
    >
      {adding ? (
        <AddAppForm
          onCancel={() => setAdding(false)}
          onAdded={(added) => {
            setAdding(false);
            setOutcome(added);
            void reload();
          }}
        />
      ) : null}
      {outcome ? <OutcomeCard outcome={outcome} onDismiss={() => setOutcome(null)} /> : null}

      {data ? (
        <SummaryLine
          items={[
            { value: apps.length, label: apps.length === 1 ? "app" : "apps" },
            { value: withProblems, label: "need attention" },
          ]}
        />
      ) : null}
      {loadError ? <InlineNotice tone="error">{loadError}</InlineNotice> : null}

      {!data ? null : apps.length > 0 ? (
        <ListCard busy={refreshing}>
          {apps.map((app) => {
            const at = `app:${app.id}`;
            const enabled = app.clients.filter(
              (c) => c.state !== "disabled" && c.state !== "missing",
            );
            const result = checks[app.id];
            return (
              <li key={app.id} className="space-y-2 px-4 py-3">
                <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between sm:gap-x-4">
                  <div className="min-w-0 flex-1 space-y-0.5 sm:min-w-96">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="text-sm font-medium">{app.name}</span>
                      <span className="font-mono text-xs text-muted-foreground">{app.id}</span>
                      {app.firstParty ? (
                        <Badge variant="secondary">{FIRST_PARTY_LABEL}</Badge>
                      ) : null}
                      {app.problems.length > 0 ? (
                        <Badge variant="secondary" className="text-amber-700">
                          Needs attention
                        </Badge>
                      ) : null}
                    </div>
                    <p className="text-xs text-muted-foreground">{platformsLine(app)}</p>
                    <p className="text-xs text-muted-foreground">
                      {metaLine([
                        ...app.clients.map(
                          (c) =>
                            `${c.clientId}: ${c.state}${c.firstParty && !app.firstParty ? `, ${FIRST_PARTY_LABEL.toLowerCase()}` : ""}`,
                        ),
                        `Added ${formatWhen(app.createdAt)}`,
                      ])}
                    </p>
                    {app.problems.map((problem) => (
                      <p key={problem} className="text-xs text-amber-700">
                        {problem}
                      </p>
                    ))}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button variant="outline" size="sm" onClick={() => void check(app.id)}>
                      <SearchCheck className="h-4 w-4" />
                      {capabilityLabel("apps.check")}
                    </Button>
                    {can(viewer, "apps:write") && app.clients.length > 0 ? (
                      app.firstParty ? (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busyId === `first-party:${app.id}`}
                          onClick={() => void setFirstParty(app, false)}
                        >
                          {busyId === `first-party:${app.id}`
                            ? "Saving…"
                            : capabilityLabel("apps.not-first-party")}
                        </Button>
                      ) : (
                        <ConfirmAction
                          align="end"
                          label={capabilityLabel("apps.first-party")}
                          question={`Mark ${app.name} as first party?`}
                          effect={FIRST_PARTY_EFFECT}
                          confirmLabel={capabilityLabel("apps.first-party")}
                          busyLabel="Saving…"
                          onConfirm={() => setFirstParty(app, true)}
                        />
                      )
                    ) : null}
                    {can(viewer, "apps:remove") ? (
                      <ConfirmAction
                        align="end"
                        icon={Trash2}
                        label={capabilityLabel("apps.remove")}
                        disabled={enabled.length > 0}
                        question={`Remove ${app.name}?`}
                        effect="Deletes the app's OAuth clients, its phone identities and the Apple tokens issued through it. Everyone is signed out of the app, and the Apple tokens are revoked at Apple. The steps to undo its console setup are shown next."
                        confirmText={app.id}
                        confirmLabel={capabilityLabel("apps.remove")}
                        busyLabel="Removing…"
                        onConfirm={() => remove(app)}
                      />
                    ) : null}
                  </div>
                </div>
                {enabled.length > 0 && can(viewer, "apps:remove") ? (
                  <p className="text-xs text-muted-foreground">
                    {`To remove this app, first disable ${enabled.map((c) => c.clientId).join(" and ")} on the OAuth clients page.`}
                  </p>
                ) : null}
                {result ? (
                  <ul className="space-y-0.5">
                    {result.checks.map((c) => (
                      <li key={`${c.subject}:${c.message}`} className="text-xs">
                        <span className={cn("font-medium", CHECK_TEXT[c.status])}>{c.status}</span>{" "}
                        <span className="font-mono">{c.subject}</span>
                        {`: ${c.message}`}
                      </li>
                    ))}
                  </ul>
                ) : null}
                <FeedbackNotice feedback={feedback.at(at)} onDismiss={feedback.clear} />
              </li>
            );
          })}
        </ListCard>
      ) : (
        <EmptyState>
          No apps have been added yet. Add an app (a placeholder ID is fine) so its phone and
          desktop builds can sign in through the system sheet and, on iPhone, with native Sign in
          with Apple.
        </EmptyState>
      )}
    </AdminLayout>
  );
}
