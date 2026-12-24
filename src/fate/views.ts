// Client views for the fate GUI prototype (plans/fate-gui.md). Each component selects only the
// fields it reads; fate masks the rest (types and runtime), and the server data views they select
// from are derived from the oRPC contract (src/fate/entities.ts), so a field the contract drops is a
// type error here. Shared by the page and its loader (users.server.ts), which must ask for the
// same request so the server snapshot fills the page.
import { view } from "react-fate";
import type {
  AdminUser,
  SessionRevocation,
  UserDirectory,
  UserDisabled,
  UserEnabled,
  Viewer,
} from "./entities";

/** The viewer's scopes: actions show only when `can(viewer, scope)` (the server still decides). */
export const ViewerView = view<Viewer>()({ id: true, scopes: true, isAdmin: true });

/** The counts above the list. */
export const DirectoryView = view<UserDirectory>()({ id: true, matched: true, summary: true });

/** Email and badges (staff, disabled, test identity). */
export const UserBadgesView = view<AdminUser>()({
  email: true,
  isAdmin: true,
  disabled: true,
  testIdentity: true,
});

/** The grey line under the email. */
export const UserMetaView = view<AdminUser>()({
  name: true,
  email: true,
  activeSessions: true,
  appTokens: true,
  lastSessionAt: true,
  lastSessionPlace: true,
  createdAt: true,
  disabled: true,
  disabledAt: true,
});

/** What the actions need to decide whether to show (same rules as the server). */
export const UserActionsView = view<AdminUser>()({
  id: true,
  email: true,
  isAdmin: true,
  activeSessions: true,
  appTokens: true,
  disabled: true,
});

/** One row: the three parts above, spread so each child resolves its own view from the row's ref. */
export const UserRowView = view<AdminUser>()({
  id: true,
  ...UserBadgesView,
  ...UserMetaView,
  ...UserActionsView,
});

/** The page's one request: the list, its counts and the viewer, for one search. */
export function usersPageRequest(search: string) {
  return {
    adminUsers: { args: { search }, list: UserRowView },
    userDirectory: { args: { search }, view: DirectoryView },
    viewer: { view: ViewerView },
  } as const;
}

/** What each write answers: its counts, plus the row it changed (refreshed in the cache). */
export const RevocationView = view<SessionRevocation>()({
  id: true,
  sessions: true,
  accessTokens: true,
  refreshTokens: true,
  user: UserRowView,
});

export const DisabledView = view<UserDisabled>()({
  id: true,
  sessions: true,
  accessTokens: true,
  refreshTokens: true,
  notified: true,
  noEventsUri: true,
  user: UserRowView,
});

export const EnabledView = view<UserEnabled>()({
  id: true,
  notified: true,
  noEventsUri: true,
  user: UserRowView,
});
