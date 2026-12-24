import { Ban, CircleCheck, LogOut, Merge, Trash2 } from "lucide-react";
import { useId, useState } from "react";
import type { FormEvent } from "react";
import {
  AccessProblem,
  EmptyState,
  ListCard,
  ListSkeleton,
  RefreshButton,
  SearchForm,
  SkeletonText,
  SummaryLine,
  fieldClass,
  formatWhen,
  metaLine,
  plural,
  useAdminData,
} from "../../components/AdminKit";
import { AdminLayout } from "../../components/AdminLayout";
import { ConfirmAction } from "../../components/ConfirmAction";
import { FeedbackNotice, InlineNotice, useFeedback } from "../../components/Notice";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import type { AdminUser, UserList } from "../../contract/admin";
import type { UserMergeResult } from "../../contract/identity";
import {
  LIST_DEFAULT_LIMIT,
  TEST_IDENTITY_HINT,
  TEST_IDENTITY_LABEL,
  USER_DELETE_EFFECT,
  USER_DISABLED_LABEL,
  USER_DISABLE_EFFECT,
  USER_ENABLE_EFFECT,
  USER_MERGE_EFFECT,
  USER_REVOKE_EFFECT,
  USER_ROLE_LABEL,
  adminArea,
  capabilityLabel,
  userDeleteBlockerText,
  userDisableBlockerText,
  userMergeBlockerText,
} from "../../lib/admin-catalog";
import { rpc } from "../../lib/rpc-client";
import { rpcErrorMessage } from "../../lib/rpc-errors";
import { useViewer } from "../../lib/use-viewer";
import { can } from "../../lib/viewer";

const AREA = adminArea("users");

/** "Told 1 app (Remy Sport). Not told (no events URL): Remy Docs." after a lifecycle change. */
function appsTold(result: {
  notified: Array<{ name: string }>;
  noEventsUri: Array<{ name: string }>;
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

/** The kept identity for a merge: an exact email or id, through users.list. */
async function findKept(ref: string): Promise<AdminUser | null> {
  const { users } = await rpc.users.list({ search: ref });
  return ref.includes("@")
    ? (users.find((u) => u.email.toLowerCase() === ref.toLowerCase()) ?? null)
    : (users.find((u) => u.id === ref) ?? null);
}

/**
 * "Merge into another Remy ID" (users.merge; plans/mobile-sign-in.md): step 1 names the Remy ID
 * to keep and reviews it, step 2 shows what happens and needs the merged address typed. A disabled
 * identity is named in step 2, and confirming there is what lets it merge (includeDisabled).
 */
function MergeInto({
  user,
  onMerge,
}: {
  user: AdminUser;
  onMerge: (keep: AdminUser, includeDisabled: boolean) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [keepRef, setKeepRef] = useState("");
  const [keep, setKeep] = useState<AdminUser | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const ids = useId();
  const label = capabilityLabel("users.merge");

  function close() {
    setOpen(false);
    setKeepRef("");
    setKeep(null);
    setProblem(null);
    setTyped("");
  }

  async function review(event: FormEvent) {
    event.preventDefault();
    const ref = keepRef.trim();
    if (!ref) {
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      const found = await findKept(ref);
      if (!found) {
        setProblem(`No user ${ref.includes("@") ? "with email" : "with id"} ${ref}.`);
        return;
      }
      const blocker = userMergeBlockerText({
        same: found.id === user.id,
        keep: { email: found.email, disabled: found.disabled ?? false },
        merge: { email: user.email, disabled: user.disabled ?? false, isAdmin: user.isAdmin },
        includeDisabled: true,
      });
      if (blocker) {
        setProblem(blocker);
        return;
      }
      setKeep(found);
    } catch (error_) {
      setProblem(rpcErrorMessage(error_));
    } finally {
      setBusy(false);
    }
  }

  async function confirm(event: FormEvent) {
    event.preventDefault();
    if (!keep || typed !== user.email) {
      return;
    }
    setBusy(true);
    try {
      await onMerge(keep, Boolean(keep.disabled || user.disabled));
      close();
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <Button
        variant="ghost"
        size="sm"
        className="-ml-3 self-start text-muted-foreground hover:text-foreground sm:ml-0 sm:-mr-3 sm:self-auto"
        onClick={() => setOpen(true)}
      >
        <Merge className="h-3.5 w-3.5" aria-hidden="true" />
        {label}
      </Button>
    );
  }

  const disabledOnes = [keep, user].flatMap((u) => (u?.disabled ? [u.email] : []));
  return (
    <div
      role="group"
      aria-label={label}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !busy) {
          close();
        }
      }}
      className="flex min-w-0 basis-full flex-col gap-2 rounded-md border border-border bg-background p-3"
    >
      {!keep ? (
        <form onSubmit={(e) => void review(e)} className="flex flex-col gap-1.5">
          <label htmlFor={`${ids}-keep`} className="text-sm font-medium text-foreground">
            Merge {user.email} into which Remy ID? (email or ID of the one to keep)
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <input
              id={`${ids}-keep`}
              value={keepRef}
              onChange={(event) => setKeepRef(event.target.value)}
              disabled={busy}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              dir="ltr"
              className={`${fieldClass} h-8 w-full sm:w-72`}
            />
            <Button type="submit" variant="outline" size="sm" disabled={busy || !keepRef.trim()}>
              {busy ? "Looking up..." : "Review"}
            </Button>
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={close}>
              Cancel
            </Button>
          </div>
          {problem ? <p className="text-xs text-destructive">{problem}</p> : null}
        </form>
      ) : (
        <form onSubmit={(e) => void confirm(e)} className="flex flex-col gap-1.5">
          <p className="text-sm font-medium text-foreground">
            Merge {user.email} into {keep.email}?
          </p>
          <p className="max-w-prose text-xs text-muted-foreground">
            {keep.email} stays (id {keep.id}); {user.email} (id {user.id}) is deleted.{" "}
            {USER_MERGE_EFFECT}
            {disabledOnes.length > 0
              ? ` ${disabledOnes.join(" and ")} ${disabledOnes.length === 1 ? "is" : "are"} disabled: confirming merges anyway.`
              : ""}
          </p>
          <label htmlFor={`${ids}-typed`} className="text-xs text-muted-foreground">
            Type{" "}
            <bdi dir="ltr" className="font-mono font-medium text-foreground">
              {user.email}
            </bdi>{" "}
            to confirm
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <input
              id={`${ids}-typed`}
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              disabled={busy}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              dir="ltr"
              className={`${fieldClass} h-8 w-full font-mono sm:w-64`}
            />
            <Button
              type="submit"
              variant="destructive"
              size="sm"
              disabled={busy || typed !== user.email}
            >
              {busy ? "Merging..." : "Merge"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => {
                setKeep(null);
                setTyped("");
              }}
            >
              Back
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

export default function AdminUsersPage() {
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const feedback = useFeedback();
  const viewer = useViewer();
  const {
    status,
    data: list,
    loadError,
    refreshing,
    refresh,
    reload,
  } = useAdminData<UserList>(
    () => rpc.users.list({ search: searchQuery || undefined, limit: LIST_DEFAULT_LIMIT }),
    "Could not load users.",
    searchQuery,
  );

  async function revokeSessions(user: AdminUser) {
    const at = `user:${user.id}`;
    try {
      const done = await rpc.users.revokeSessions({ userId: user.id });
      feedback.success(
        at,
        `Signed ${user.email} out everywhere: removed ${plural(done.sessions, "session")}, ${plural(done.accessTokens, "access token")} and ${plural(done.refreshTokens, "refresh token")}. App consents are kept.`,
      );
      await reload();
    } catch (error_) {
      feedback.error(at, rpcErrorMessage(error_));
    }
  }

  async function disableUser(user: AdminUser) {
    const at = `user:${user.id}`;
    try {
      const done = await rpc.users.disable({ userId: user.id });
      feedback.success(
        at,
        `Disabled ${user.email} everywhere: removed ${plural(done.sessions, "session")} and ${plural(done.accessTokens + done.refreshTokens, "app token")}. ${appsTold(done)}`,
      );
      await reload();
    } catch (error_) {
      feedback.error(at, rpcErrorMessage(error_));
    }
  }

  async function enableUser(user: AdminUser) {
    const at = `user:${user.id}`;
    try {
      const done = await rpc.users.enable({ userId: user.id });
      feedback.success(at, `Enabled ${user.email} again. ${appsTold(done)}`);
      await reload();
    } catch (error_) {
      feedback.error(at, rpcErrorMessage(error_));
    }
  }

  async function deleteUser(user: AdminUser) {
    const at = "users";
    try {
      const done = await rpc.users.delete({ userId: user.id });
      feedback.success(
        at,
        `Deleted ${user.email}: removed ${plural(done.sessions, "session")}, ${plural(done.accounts, "linked sign-in")}, ${plural(done.accessTokens + done.refreshTokens, "app token")} and ${plural(done.consents, "consent")}. ${appsTold(done)}`,
      );
      await reload();
    } catch (error_) {
      feedback.error(`user:${user.id}`, rpcErrorMessage(error_));
    }
  }

  async function mergeUser(user: AdminUser, keep: AdminUser, includeDisabled: boolean) {
    try {
      const done: UserMergeResult = await rpc.users.merge({
        keepUserId: keep.id,
        mergeUserId: user.id,
        ...(includeDisabled ? { includeDisabled: true } : null),
      });
      feedback.success(
        "users",
        `Merged ${done.merged.email} into ${done.kept.email}: moved ${plural(done.links, "sign-in link")}, removed ${plural(done.sessions, "session")}, ${plural(done.accessTokens + done.refreshTokens, "app token")} and ${plural(done.consents, "consent")}. ${appsTold(done)}`,
      );
      await reload();
    } catch (error_) {
      feedback.error(`user:${user.id}`, rpcErrorMessage(error_));
    }
  }

  const users = list?.users ?? [];
  const matched = list?.matched ?? 0;
  const summary = list?.summary;
  const showPage = status === "loading" || status === "ready";

  return (
    <AdminLayout
      current={AREA.page}
      title={AREA.title}
      description={AREA.description}
      actions={
        showPage ? (
          <RefreshButton
            onRefresh={refresh}
            refreshing={refreshing}
            disabled={status === "loading"}
          />
        ) : undefined
      }
    >
      {status === "signed_out" || status === "forbidden" ? (
        <AccessProblem status={status} />
      ) : (
        <>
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
          ) : (
            <SkeletonText className="w-64 max-w-full" />
          )}

          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <SearchForm
              label="Search users"
              placeholder="Search email, name, or ID..."
              value={searchInput}
              onChange={setSearchInput}
              onSubmit={() => setSearchQuery(searchInput.trim())}
              onClear={() => {
                setSearchInput("");
                setSearchQuery("");
              }}
              active={searchQuery !== ""}
            />
            <span className="text-xs text-muted-foreground">
              {list
                ? users.length < matched
                  ? `${users.length} of ${matched} users shown`
                  : `${plural(users.length, "user")} shown`
                : null}
            </span>
          </div>

          {loadError ? <InlineNotice tone="error">{loadError}</InlineNotice> : null}
          <FeedbackNotice feedback={feedback.at("users")} onDismiss={feedback.clear} />

          {!list ? (
            status === "loading" ? (
              <ListSkeleton label="Loading users" />
            ) : null
          ) : users.length > 0 ? (
            <ListCard busy={refreshing}>
              {users.map((u) => {
                const at = `user:${u.id}`;
                const canRevoke =
                  can(viewer, "users:revoke") && (u.activeSessions > 0 || u.appTokens > 0);
                const disabled = u.disabled ?? false;
                // Shown only where the server would allow it (it still decides).
                const canDisable =
                  can(viewer, "users:disable") &&
                  userDisableBlockerText({ ...u, disabled }) === null;
                const canEnable = can(viewer, "users:disable") && disabled;
                const canDelete =
                  can(viewer, "users:delete") && userDeleteBlockerText({ ...u, disabled }) === null;
                // Never merges staff away (it would delete them); the kept one is chosen in step 1.
                const canMerge = can(viewer, "users:merge") && !u.isAdmin;
                return (
                  <li key={u.id} className="space-y-2 px-4 py-3">
                    {/* Wraps the confirm row below the text when it needs the width. */}
                    <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-x-4">
                      <div className="min-w-0 flex-1 space-y-0.5 sm:min-w-96">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          <span className="text-sm font-medium break-all">{u.email}</span>
                          {u.isAdmin ? (
                            <Badge variant="secondary">{USER_ROLE_LABEL.staff}</Badge>
                          ) : null}
                          {disabled ? (
                            <Badge variant="destructive">{USER_DISABLED_LABEL}</Badge>
                          ) : null}
                          {u.testIdentity ? (
                            <Badge variant="outline" title={TEST_IDENTITY_HINT}>
                              {TEST_IDENTITY_LABEL}
                            </Badge>
                          ) : null}
                        </div>
                        <p className="text-xs text-muted-foreground">
                          {metaLine([
                            u.name && u.name !== u.email ? u.name : null,
                            plural(u.activeSessions, "session"),
                            u.appTokens > 0 ? plural(u.appTokens, "app token") : null,
                            u.lastSessionAt
                              ? `Last active ${formatWhen(u.lastSessionAt)}${u.lastSessionPlace ? ` (signed in from ${u.lastSessionPlace})` : ""}`
                              : null,
                            `Joined ${formatWhen(u.createdAt)}`,
                            disabled && u.disabledAt
                              ? `${USER_DISABLED_LABEL} ${formatWhen(u.disabledAt)}`
                              : null,
                          ])}
                        </p>
                      </div>
                      {canRevoke ? (
                        <ConfirmAction
                          align="end"
                          variant="ghost"
                          icon={LogOut}
                          label={capabilityLabel("users.revoke-sessions")}
                          question={`${capabilityLabel("users.revoke-sessions")} for ${u.email}?`}
                          effect={USER_REVOKE_EFFECT}
                          confirmLabel="Revoke"
                          busyLabel="Revoking..."
                          onConfirm={() => revokeSessions(u)}
                        />
                      ) : null}
                      {canDisable ? (
                        <ConfirmAction
                          align="end"
                          variant="ghost"
                          icon={Ban}
                          label={capabilityLabel("users.disable")}
                          question={`${capabilityLabel("users.disable")} ${u.email} everywhere?`}
                          effect={USER_DISABLE_EFFECT}
                          confirmLabel={capabilityLabel("users.disable")}
                          busyLabel="Disabling..."
                          onConfirm={() => disableUser(u)}
                        />
                      ) : null}
                      {canEnable ? (
                        <ConfirmAction
                          align="end"
                          variant="ghost"
                          icon={CircleCheck}
                          label={capabilityLabel("users.enable")}
                          question={`${capabilityLabel("users.enable")} ${u.email}?`}
                          effect={USER_ENABLE_EFFECT}
                          confirmLabel={capabilityLabel("users.enable")}
                          busyLabel="Enabling..."
                          onConfirm={() => enableUser(u)}
                        />
                      ) : null}
                      {canDelete ? (
                        <ConfirmAction
                          align="end"
                          variant="ghost"
                          icon={Trash2}
                          label={capabilityLabel("users.delete")}
                          question={`${capabilityLabel("users.delete")} ${u.email}'s Remy ID?`}
                          effect={USER_DELETE_EFFECT}
                          confirmText={u.email}
                          confirmLabel={capabilityLabel("users.delete")}
                          busyLabel="Deleting..."
                          onConfirm={() => deleteUser(u)}
                        />
                      ) : null}
                      {canMerge ? (
                        <MergeInto user={u} onMerge={(keep, inc) => mergeUser(u, keep, inc)} />
                      ) : null}
                    </div>
                    <FeedbackNotice feedback={feedback.at(at)} onDismiss={feedback.clear} />
                  </li>
                );
              })}
            </ListCard>
          ) : (
            <EmptyState>
              {searchQuery ? "No users match your search." : "No users have signed in yet."}
            </EmptyState>
          )}
        </>
      )}
    </AdminLayout>
  );
}
