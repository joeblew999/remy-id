// The fate server for the fate GUI prototype (plans/fate-gui.md): sources, lists, queries and
// mutations that are thin adapters over the oRPC router. Every read calls a contract procedure
// (users.list, account.me) and every write calls one (users.revokeSessions, users.disable,
// users.enable) through `ctx.rpc` (src/fate/context.ts), so access rules, domain code and audit stay
// in one place and the CLI and MCP are untouched. fate adds masking, a normalized cache, server
// snapshots for page loads and live updates over void/live.
//
// The fate Vite plugin imports this module in Node to generate src/fate/client.generated.ts, so it
// loads no Worker-only code at import time: the request context (and with it the router) is loaded
// lazily, inside the request.
import {
  FateRequestError,
  createFateServer,
  createSourcePlan,
  resolveSourceById,
} from "@nkzw/fate/server";
import type {
  LiveEventBus,
  SourceDefinition,
  SourceInput,
  SourceRegistry,
} from "@nkzw/fate/server";
import type { CloudContext } from "void";
import { createVoidFateLive } from "void-fate/server";
import type { z } from "zod";
import { RevokeSessionsInputSchema, UserListInputSchema } from "../contract/admin";
import { UserDisableInputSchema, UserRefInputSchema } from "../contract/identity";
import type { UserList } from "../contract/admin";
import { LIST_DEFAULT_LIMIT } from "../lib/admin-catalog";
import type { FateContext, WriteResultRow } from "./context";
import {
  adminUserDataView,
  adminUsersList,
  sessionRevocationDataView,
  userDirectoryDataView,
  userDisabledDataView,
  userEnabledDataView,
  viewerDataView,
} from "./entities";
import type {
  AdminUserRow,
  SessionRevocationRow,
  UserDirectoryRow,
  UserDisabledRow,
  UserEnabledRow,
  ViewerRow,
} from "./entities";

export type {
  AdminUser,
  SessionRevocation,
  UserDirectory,
  UserDisabled,
  UserEnabled,
  Viewer,
} from "./entities";

// ---------------------------------------------------------------------------------------------
// oRPC → fate errors
// ---------------------------------------------------------------------------------------------

/** oRPC codes the router throws (src/app/rpc.ts) → fate's protocol codes. */
const FATE_CODE = {
  BAD_REQUEST: "BAD_REQUEST",
  UNAUTHORIZED: "UNAUTHORIZED",
  FORBIDDEN: "FORBIDDEN",
  NOT_FOUND: "NOT_FOUND",
} as const;

function isFateCode(code: string): code is keyof typeof FATE_CODE {
  return Object.hasOwn(FATE_CODE, code);
}

/**
 * Runs one router call and turns an ORPCError into a FateRequestError with the same message, so a
 * domain refusal ("staff can't be disabled", 400) reaches `result.error` of the action and a missing
 * scope (401/403) reaches the error boundary, as fate's actions expect.
 */
export async function viaRouter<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "name" in error &&
      error.name === "ORPCError" &&
      "code" in error &&
      typeof error.code === "string" &&
      isFateCode(error.code)
    ) {
      const message = "message" in error && typeof error.message === "string" ? error.message : "";
      throw new FateRequestError(FATE_CODE[error.code], message);
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Sources: how fate loads a record by id. Each one asks the router.
// ---------------------------------------------------------------------------------------------

/** users.list for one search, once per request (the list and its counts share it). */
function usersPage(ctx: FateContext, search: string): Promise<UserList> {
  return ctx.once(`users.list:${search}`, () =>
    viaRouter(() => ctx.rpc.users.list({ search: search || undefined, limit: LIST_DEFAULT_LIMIT })),
  );
}

const adminUserSource: SourceDefinition<AdminUserRow> = { id: "id", view: adminUserDataView };
const userDirectorySource: SourceDefinition<UserDirectoryRow> = {
  id: "id",
  view: userDirectoryDataView,
};
const viewerSource: SourceDefinition<ViewerRow> = { id: "id", view: viewerDataView };
const sessionRevocationSource: SourceDefinition<SessionRevocationRow> = {
  id: "id",
  view: sessionRevocationDataView,
};
const userDisabledSource: SourceDefinition<UserDisabledRow> = {
  id: "id",
  view: userDisabledDataView,
};
const userEnabledSource: SourceDefinition<UserEnabledRow> = { id: "id", view: userEnabledDataView };

/** A result source reads back what this request's write answered (src/fate/context.ts `results`). */
function readResults<Row extends WriteResultRow>(type: string) {
  return async ({ ctx, ids }: { ctx: FateContext; ids: Array<string> }): Promise<Array<Row>> =>
    ids.flatMap((id) => {
      const row = ctx.results.get(`${type}:${id}`);
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stored by answer() for this type
      return row ? [row as Row] : [];
    });
}

const registry: SourceRegistry<FateContext> = new Map();
registry.set(adminUserSource, {
  // By id: users.list matches ids by substring, so keep exact matches only. A `users.get({ ids })`
  // procedure would make this one exact query (plans/fate-gui.md, step 1).
  byIds: async ({ ctx, ids }: { ctx: FateContext; ids: Array<string> }) => {
    const pages = await Promise.all(ids.map((id) => usersPage(ctx, id)));
    return pages.flatMap((page, index) => page.users.filter((user) => user.id === ids[index]));
  },
});
registry.set(userDirectorySource, {
  byIds: async ({ ctx, ids }: { ctx: FateContext; ids: Array<string> }) =>
    Promise.all(
      ids.map(async (search): Promise<UserDirectoryRow> => {
        const page = await usersPage(ctx, search);
        return { id: search, search, matched: page.matched, summary: page.summary };
      }),
    ),
});
registry.set(viewerSource, {
  byIds: async ({ ctx, ids }: { ctx: FateContext; ids: Array<string> }) => {
    const me = await viewerOf(ctx);
    return ids.includes(me.id) ? [me] : [];
  },
});
registry.set(sessionRevocationSource, { byIds: readResults("SessionRevocation") });
registry.set(userDisabledSource, { byIds: readResults("UserDisabled") });
registry.set(userEnabledSource, { byIds: readResults("UserEnabled") });

const SOURCES: ReadonlyMap<string, SourceDefinition> = new Map<string, SourceDefinition>([
  ["AdminUser", adminUserSource],
  ["UserDirectory", userDirectorySource],
  ["Viewer", viewerSource],
  ["SessionRevocation", sessionRevocationSource],
  ["UserDisabled", userDisabledSource],
  ["UserEnabled", userEnabledSource],
]);

const sources = {
  getSource(target: { typeName: string } | { view: { typeName: string } }): SourceDefinition {
    const typeName = "view" in target ? target.view.typeName : target.typeName;
    const source = SOURCES.get(typeName);
    if (!source) {
      throw new Error(`remy-id fate: no source for ${typeName}`);
    }
    return source;
  },
  registry,
};

async function viewerOf(ctx: FateContext): Promise<ViewerRow> {
  const me = await ctx.once("account.me", () => viaRouter(() => ctx.rpc.account.me({})));
  return { ...me, id: me.user?.id ?? "anonymous" };
}

/** Saves a write's answer for its source, then reads it back with the client's selection. */
function answer<Row extends WriteResultRow>(
  ctx: FateContext,
  source: SourceDefinition<Row>,
  row: Row & { id: string },
  selection: SourceInput,
): Promise<Row> {
  ctx.results.set(`${source.view.typeName}:${row.id}`, row);
  return resolveSourceById({ ctx, id: row.id, input: selection, registry, source }).then(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the source returns its own rows
    (selected) => selected as Row,
  );
}

// ---------------------------------------------------------------------------------------------
// The server
// ---------------------------------------------------------------------------------------------

/** `search` only: the list's filter, straight from the contract's users.list input. */
const SearchArgs = UserListInputSchema.pick({ search: true });

interface ReadOptions {
  ctx: FateContext;
  input: SourceInput<z.output<typeof SearchArgs> | undefined>;
}

/**
 * A write's options, as the example in fate's repo types them: `select` and `selectionArgs`, not
 * fate's own `selection`, because a resolver whose options name `selection` loses its input and
 * output types in `InferFateAPI` (fate 3.5.0), and the client's `.with()` results become `{}`.
 */
interface WriteOptions<Input> {
  ctx: FateContext;
  input: Input;
  select: Array<string>;
  selectionArgs?: SourceInput["selectionArgs"];
}

export const Root = {
  adminUsers: adminUsersList,
  userDirectory: userDirectoryDataView,
  viewer: viewerDataView,
};

/**
 * The fate server, given how a request becomes a FateContext and where live updates go. Tests build
 * one over `fateContextFor(asSession(…))`; the app's is `fateServer` below.
 */
export function createRemyFateServer(options: {
  context: (request: { adapterContext?: CloudContext; request: Request }) => Promise<FateContext>;
  live: LiveEventBus;
}) {
  const { live } = options;
  return createFateServer({
    complexity: { breadth: 300, complexity: 5000, depth: 6 },
    context: ({ adapterContext, request }: { adapterContext?: CloudContext; request: Request }) =>
      options.context({ adapterContext, request }),
    lists: {
      adminUsers: {
        args: SearchArgs,
        resolve: async ({ ctx, input }: ReadOptions) => {
          const page = await usersPage(ctx, input.args?.search?.trim() ?? "");
          // Mask each row to the client's selection, as a source read would.
          const plan = createSourcePlan({ ...input, ctx, registry, source: adminUserSource });
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- masked AdminUser rows
          const nodes = (await plan.resolveMany(page.users)) as Array<AdminUserRow>;
          return {
            items: nodes.map((node) => ({ cursor: String(node.id), node })),
            pagination: { hasNext: false, hasPrevious: false },
          };
        },
        type: "AdminUser",
      },
    },
    live: {
      bus: live,
      // Staff follow user rows; `canRead` reads the row through the router (users:read), so only a
      // caller who may list users can follow one. Everything else is refused.
      authorize: ({ canRead, topic }) =>
        topic.kind === "entity" && topic.type === "AdminUser" && canRead(),
    },
    maxPageSize: 250,
    mutations: {
      "users.revokeSessions": {
        input: RevokeSessionsInputSchema,
        resolve: async ({
          ctx,
          input,
          select,
          selectionArgs,
        }: WriteOptions<z.output<typeof RevokeSessionsInputSchema>>) => {
          const done = await viaRouter(() => ctx.rpc.users.revokeSessions(input));
          live.update("AdminUser", input.userId);
          return answer(
            ctx,
            sessionRevocationSource,
            { ...done, id: done.userId },
            {
              select,
              selectionArgs,
            },
          );
        },
        type: "SessionRevocation",
      },
      "users.disable": {
        input: UserDisableInputSchema,
        resolve: async ({
          ctx,
          input,
          select,
          selectionArgs,
        }: WriteOptions<z.output<typeof UserDisableInputSchema>>) => {
          const done = await viaRouter(() => ctx.rpc.users.disable(input));
          live.update("AdminUser", input.userId);
          return answer(
            ctx,
            userDisabledSource,
            { ...done, id: done.userId },
            {
              select,
              selectionArgs,
            },
          );
        },
        type: "UserDisabled",
      },
      "users.enable": {
        input: UserRefInputSchema,
        resolve: async ({
          ctx,
          input,
          select,
          selectionArgs,
        }: WriteOptions<z.output<typeof UserRefInputSchema>>) => {
          const done = await viaRouter(() => ctx.rpc.users.enable(input));
          live.update("AdminUser", input.userId);
          return answer(
            ctx,
            userEnabledSource,
            { ...done, id: done.userId },
            {
              select,
              selectionArgs,
            },
          );
        },
        type: "UserEnabled",
      },
    },
    queries: {
      userDirectory: {
        args: SearchArgs,
        resolve: async ({ ctx, input }: ReadOptions) =>
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the source's own row
          (await resolveSourceById({
            ctx,
            id: input.args?.search?.trim() ?? "",
            input,
            registry,
            source: userDirectorySource,
          })) as UserDirectoryRow | null,
      },
      viewer: {
        resolve: async ({ ctx, input }: ReadOptions) => {
          const me = await viewerOf(ctx);
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the source's own row
          return (await resolveSourceById({
            ctx,
            id: me.id,
            input,
            registry,
            source: viewerSource,
          })) as ViewerRow | null;
        },
      },
    },
    roots: Root,
    sources,
  });
}

export const fateLive = createVoidFateLive();
export const { live } = fateLive;

export const fateServer = createRemyFateServer({
  context: async (request) => (await import("./context")).requestFateContext(request),
  live,
});

// fate's code generator reads the data views a server module exports to describe each type's
// relations to the client (a write's `user` → AdminUser), so export them all.
export {
  adminUserDataView,
  sessionRevocationDataView,
  userDirectoryDataView,
  userDisabledDataView,
  userEnabledDataView,
  viewerDataView,
} from "./entities";
