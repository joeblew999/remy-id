// The staff user list rebuilt on fate: the prototype behind plans/fate-gui.md, next to the real
// /admin/users (src/pages/admin/users.tsx), which it does not change.
//
// - The first HTML comes with its data: users.server.ts runs the page's fate request in-process and
//   FatePage hydrates the cache from its snapshot (no loading skeleton, no browser fetch on load).
// - Each component reads only what its view selects (UserBadgesView, UserMetaView, …); the row's
//   ref carries all of them, and fate masks the rest, in types and at run time.
// - Writes are fate actions with React's useActionState. Each one calls the same oRPC procedure the
//   old page, the CLI and MCP call (users.revokeSessions, users.disable, users.enable), and its
//   answer refreshes the row in fate's cache: no reload of the list.
// - Rows are live views: a user disabled or enabled from another tab updates here over void/live.
import { Ban, CircleCheck, LogOut } from "lucide-react";
import {
  Component,
  useActionState,
  useId,
  useMemo,
  useState,
  useSyncExternalStore,
  useTransition,
} from "react";
import type { ReactNode } from "react";
import { useFateClient, useLiveView, useRefetch, useView } from "react-fate";
import type { ViewRef } from "react-fate";
import { FatePage, usePageRequest } from "void-fate/react";
import {
  AccessProblem,
  EmptyState,
  ListCard,
  ListSkeleton,
  RefreshButton,
  SearchForm,
  SummaryLine,
  formatWhen,
  metaLine,
  plural,
} from "../../../components/AdminKit";
import { AdminLayout } from "../../../components/AdminLayout";
import { InlineNotice } from "../../../components/Notice";
import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import {
  DirectoryView,
  DisabledView,
  EnabledView,
  RevocationView,
  UserActionsView,
  UserBadgesView,
  UserMetaView,
  UserRowView,
  ViewerView,
  usersPageRequest,
} from "../../../fate/views";
import {
  TEST_IDENTITY_HINT,
  TEST_IDENTITY_LABEL,
  USER_DISABLED_LABEL,
  USER_DISABLE_EFFECT,
  USER_ENABLE_EFFECT,
  USER_REVOKE_EFFECT,
  USER_ROLE_LABEL,
  adminArea,
  capabilityLabel,
  userDisableBlockerText,
} from "../../../lib/admin-catalog";
import type { Scope } from "../../../lib/scopes";
import type { Props } from "./users.server";

const AREA = adminArea("users");

/** "Told 1 app (Remy Sport)." after a lifecycle change (as on /admin/users). */
function appsTold(result: {
  notified: ReadonlyArray<{ name: string }>;
  noEventsUri: ReadonlyArray<{ name: string }>;
}): string {
  const told =
    result.notified.length > 0
      ? `Told ${plural(result.notified.length, "app")} (${result.notified.map((a) => a.name).join(", ")}).`
      : "No app had to be told.";
  const missing =
    result.noEventsUri.length > 0
      ? ` Not told (no events URL): ${result.noEventsUri.map((a) => a.name).join(", ")}.`
      : "";
  return `${told}${missing}`;
}

const subscribeNever = () => () => {};

/**
 * Times in the reader's own time zone once the page runs in the browser, and in UTC in the server's
 * HTML and while React hydrates it: the Worker doesn't know the reader's zone, and a different
 * string would fail hydration (React then drops the server HTML and fate fetches the page again).
 */
function useWhen(): (ms: number | null | undefined) => string {
  const inBrowser = useSyncExternalStore(
    subscribeNever,
    () => true,
    () => false,
  );
  return inBrowser ? formatWhen : formatUtc;
}

function formatUtc(ms: number | null | undefined): string {
  if (!ms) {
    return "—";
  }
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) {
    return "—";
  }
  return `${date.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" })} UTC`;
}

/** Errors the error boundary gets: a missing scope (401/403) or a failure, not a refusal. */
class FateErrorBoundary extends Component<{ children: ReactNode }, { error: unknown }> {
  override state: { error: unknown } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  override render() {
    const { error } = this.state;
    if (error === null) {
      return this.props.children;
    }
    const code = typeof error === "object" && error && "code" in error ? error.code : null;
    if (code === "UNAUTHORIZED" || code === "FORBIDDEN") {
      return <AccessProblem status={code === "UNAUTHORIZED" ? "signed_out" : "forbidden"} />;
    }
    return <InlineNotice tone="error">Could not load users.</InlineNotice>;
  }
}

/** The viewer's scopes, read through fate (`account.me`); the server still decides every call. */
type ScopeCheck = (scope: Scope) => boolean;

/**
 * A two-step confirm whose second step is a form: React runs its action in a transition, and the
 * fate action's `pending` keeps the button busy until the server answers.
 */
function ConfirmForm({
  icon: Icon,
  label,
  question,
  effect,
  busyLabel,
  pending,
  action,
}: {
  icon: typeof LogOut;
  label: string;
  question: string;
  effect: string;
  busyLabel: string;
  pending: boolean;
  action: () => void;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  if (!open && !pending) {
    return (
      <Button variant="ghost" size="sm" className="self-start" onClick={() => setOpen(true)}>
        <Icon className="h-3.5 w-3.5" aria-hidden="true" />
        {label}
      </Button>
    );
  }
  return (
    <form
      aria-labelledby={id}
      action={() => {
        action();
        setOpen(false);
      }}
      className="flex basis-full flex-col gap-1.5 rounded-md border border-border bg-background p-3"
    >
      <p id={id} className="text-sm font-medium text-foreground">
        {question}
      </p>
      <p className="max-w-prose text-xs text-muted-foreground">{effect}</p>
      <div className="flex items-center gap-2">
        <Button type="submit" variant="destructive" size="sm" disabled={pending}>
          {pending ? busyLabel : label}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={pending}
          onClick={() => setOpen(false)}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}

function RevokeSessions({ user, available, current }: ActionProps) {
  const fate = useFateClient();
  const [state, revoke, pending] = useActionState(
    fate.actions.users.revokeSessions.with(RevocationView),
    null,
  );
  const label = capabilityLabel("users.revoke-sessions");
  return (
    <>
      {available ? (
        <ConfirmForm
          icon={LogOut}
          label={label}
          question={`${label} for ${user.email}?`}
          effect={USER_REVOKE_EFFECT}
          busyLabel="Revoking..."
          pending={pending}
          action={() => revoke({ input: { userId: user.id } })}
        />
      ) : null}
      {state?.error ? <InlineNotice tone="error">{state.error.message}</InlineNotice> : null}
      {state?.result && current ? (
        <InlineNotice tone="success">
          Signed {user.email} out everywhere: removed {plural(state.result.sessions, "session")},{" "}
          {plural(state.result.accessTokens, "access token")} and{" "}
          {plural(state.result.refreshTokens, "refresh token")}. App consents are kept.
        </InlineNotice>
      ) : null}
    </>
  );
}

function DisableUser({ user, available, current }: ActionProps) {
  const fate = useFateClient();
  const [state, disable, pending] = useActionState(
    fate.actions.users.disable.with(DisabledView),
    null,
  );
  const label = capabilityLabel("users.disable");
  return (
    <>
      {available ? (
        <ConfirmForm
          icon={Ban}
          label={label}
          question={`${label} ${user.email} everywhere?`}
          effect={USER_DISABLE_EFFECT}
          busyLabel="Disabling..."
          pending={pending}
          action={() => disable({ input: { userId: user.id } })}
        />
      ) : null}
      {state?.error ? <InlineNotice tone="error">{state.error.message}</InlineNotice> : null}
      {state?.result && current ? (
        <InlineNotice tone="success">
          Disabled {user.email} everywhere: removed {plural(state.result.sessions, "session")} and{" "}
          {plural(state.result.accessTokens + state.result.refreshTokens, "app token")}.{" "}
          {appsTold(state.result)}
        </InlineNotice>
      ) : null}
    </>
  );
}

function EnableUser({ user, available, current }: ActionProps) {
  const fate = useFateClient();
  const [state, enable, pending] = useActionState(
    fate.actions.users.enable.with(EnabledView),
    null,
  );
  const label = capabilityLabel("users.enable");
  return (
    <>
      {available ? (
        <ConfirmForm
          icon={CircleCheck}
          label={label}
          question={`${label} ${user.email}?`}
          effect={USER_ENABLE_EFFECT}
          busyLabel="Enabling..."
          pending={pending}
          action={() => enable({ input: { userId: user.id } })}
        />
      ) : null}
      {state?.error ? <InlineNotice tone="error">{state.error.message}</InlineNotice> : null}
      {state?.result && current ? (
        <InlineNotice tone="success">
          Enabled {user.email} again. {appsTold(state.result)}
        </InlineNotice>
      ) : null}
    </>
  );
}

/**
 * An action stays mounted while the viewer holds its scope, so its answer outlives the button: the
 * row it changed refreshes (fate's cache), and e.g. "Revoke" has nothing left to revoke.
 */
interface ActionProps {
  user: { id: string; email: string };
  /** Show the button (the server would allow it now). */
  available: boolean;
  /** The last answer still describes the row (e.g. "Disabled …" while the user is disabled). */
  current: boolean;
}

/** Email and badges: reads UserBadgesView only (masking: nothing else is there to read). */
function UserBadges({ user: ref }: { user: ViewRef<"AdminUser"> }) {
  const user = useView(UserBadgesView, ref);
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <span className="text-sm font-medium break-all">{user.email}</span>
      {user.isAdmin ? <Badge variant="secondary">{USER_ROLE_LABEL.staff}</Badge> : null}
      {user.disabled ? <Badge variant="destructive">{USER_DISABLED_LABEL}</Badge> : null}
      {user.testIdentity ? (
        <Badge variant="outline" title={TEST_IDENTITY_HINT}>
          {TEST_IDENTITY_LABEL}
        </Badge>
      ) : null}
    </div>
  );
}

/** The grey line under the email: reads UserMetaView only. */
function UserMeta({ user: ref }: { user: ViewRef<"AdminUser"> }) {
  const u = useView(UserMetaView, ref);
  const when = useWhen();
  return (
    <p className="text-xs text-muted-foreground">
      {metaLine([
        u.name && u.name !== u.email ? u.name : null,
        plural(u.activeSessions, "session"),
        u.appTokens > 0 ? plural(u.appTokens, "app token") : null,
        u.lastSessionAt
          ? `Last active ${when(u.lastSessionAt)}${u.lastSessionPlace ? ` (signed in from ${u.lastSessionPlace})` : ""}`
          : null,
        `Joined ${when(u.createdAt)}`,
        u.disabled && u.disabledAt ? `${USER_DISABLED_LABEL} ${when(u.disabledAt)}` : null,
      ])}
    </p>
  );
}

/** The actions a row offers, shown only where the server would allow them (it still decides). */
function UserActions({ user: ref, can }: { user: ViewRef<"AdminUser">; can: ScopeCheck }) {
  const u = useView(UserActionsView, ref);
  const disabled = u.disabled ?? false;
  const canRevoke = can("users:revoke") && (u.activeSessions > 0 || u.appTokens > 0);
  const canDisable = can("users:disable") && userDisableBlockerText({ ...u, disabled }) === null;
  const canEnable = can("users:disable") && disabled;
  return (
    <div className="flex flex-col gap-2 sm:items-end">
      {can("users:revoke") ? <RevokeSessions user={u} available={canRevoke} current /> : null}
      {can("users:disable") ? (
        <>
          <DisableUser user={u} available={canDisable} current={disabled} />
          <EnableUser user={u} available={canEnable} current={!disabled} />
        </>
      ) : null}
    </div>
  );
}

/** One row: a live view of UserRowView, so a change made elsewhere shows here too. */
function UserRow({ user: ref, can }: { user: ViewRef<"AdminUser">; can: ScopeCheck }) {
  useLiveView(UserRowView, ref);
  return (
    <li className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-start sm:justify-between sm:gap-x-4">
      <div className="min-w-0 flex-1 space-y-0.5">
        <UserBadges user={ref} />
        <UserMeta user={ref} />
      </div>
      <UserActions user={ref} can={can} />
    </li>
  );
}

function Users({ initialSearch }: { initialSearch: string }) {
  const [input, setInput] = useState(initialSearch);
  const [search, setSearch] = useState(initialSearch);
  const [searching, startSearch] = useTransition();
  const [refreshing, startRefresh] = useTransition();
  const request = useMemo(() => usersPageRequest(search), [search]);
  const { adminUsers, userDirectory, viewer } = usePageRequest(request);
  const refetch = useRefetch(request);
  const directory = useView(DirectoryView, userDirectory);
  const me = useView(ViewerView, viewer);
  const scopes = new Set<string>(me?.scopes ?? []);
  const can: ScopeCheck = (scope) => scopes.has(scope);
  const summary = directory?.summary;
  const matched = directory?.matched ?? 0;

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        {summary ? (
          <SummaryLine
            items={[
              { value: summary.totalUsers, label: summary.totalUsers === 1 ? "user" : "users" },
              { value: summary.adminUsers, label: USER_ROLE_LABEL.staff.toLowerCase() },
              {
                value: summary.activeSessions,
                label: summary.activeSessions === 1 ? "active session" : "active sessions",
              },
              ...(summary.disabledUsers
                ? [{ value: summary.disabledUsers, label: USER_DISABLED_LABEL.toLowerCase() }]
                : []),
            ]}
          />
        ) : null}
        <RefreshButton
          refreshing={refreshing}
          onRefresh={() =>
            startRefresh(async () => {
              await refetch();
            })
          }
        />
      </div>

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <SearchForm
          label="Search users"
          placeholder="Search email, name, or ID..."
          value={input}
          onChange={setInput}
          onSubmit={() => startSearch(() => setSearch(input.trim()))}
          onClear={() => {
            setInput("");
            startSearch(() => setSearch(""));
          }}
          active={search !== ""}
        />
        <span className="text-xs text-muted-foreground">
          {adminUsers.length < matched
            ? `${adminUsers.length} of ${matched} users shown`
            : `${plural(adminUsers.length, "user")} shown`}
        </span>
      </div>

      {adminUsers.length > 0 ? (
        <ListCard busy={searching}>
          {adminUsers.map((user) => (
            <UserRow key={user.id} user={user} can={can} />
          ))}
        </ListCard>
      ) : (
        <EmptyState>
          {search ? "No users match your search." : "No users have signed in yet."}
        </EmptyState>
      )}
    </>
  );
}

export default function FateUsersPage(props: Props) {
  const page =
    props.status === "found"
      ? ({ status: "found", snapshot: props.snapshot } as const)
      : ({ status: "navigated" } as const);
  return (
    <AdminLayout
      current={AREA.page}
      title={`${AREA.title} (fate prototype)`}
      description="The staff user list on fate: server-rendered first data, masked views, actions over the same oRPC procedures, live rows."
    >
      <FateErrorBoundary>
        <FatePage
          {...page}
          record="admin-users"
          missing={<EmptyState>No users have signed in yet.</EmptyState>}
          preview={<ListSkeleton label="Loading users" />}
          unavailable={<AccessProblem status="forbidden" />}
        >
          <Users initialSearch={props.search} />
        </FatePage>
      </FateErrorBoundary>
    </AdminLayout>
  );
}
