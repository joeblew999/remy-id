import { Ban, CircleCheck, LogOut, Trash2 } from "lucide-react";
import { useState } from "react";
import {
  AccessProblem,
  EmptyState,
  ListCard,
  ListSkeleton,
  RefreshButton,
  SearchForm,
  SkeletonText,
  SummaryLine,
  formatWhen,
  metaLine,
  plural,
  useAdminData,
} from "../../components/AdminKit";
import { AdminLayout } from "../../components/AdminLayout";
import { ConfirmAction } from "../../components/ConfirmAction";
import { FeedbackNotice, InlineNotice, useFeedback } from "../../components/Notice";
import { Badge } from "../../components/ui/badge";
import type { AdminUser, UserList } from "../../contract/admin";
import {
  LIST_DEFAULT_LIMIT,
  TEST_IDENTITY_HINT,
  TEST_IDENTITY_LABEL,
  USER_DELETE_EFFECT,
  USER_DISABLED_LABEL,
  USER_DISABLE_EFFECT,
  USER_ENABLE_EFFECT,
  USER_REVOKE_EFFECT,
  USER_ROLE_LABEL,
  adminArea,
  capabilityLabel,
  userDeleteBlockerText,
  userDisableBlockerText,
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
