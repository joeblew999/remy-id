# The GUI on fate, or on Void's own loaders

Status: **parked** — the owner decided 2026-12-24: not fate for Remy ID now; pages move to Void loaders that call
the contract in-process ([void-follow-ups.md](void-follow-ups.md)). The prototype is kept on the `fate-prototype`
branch. Look again when two pages show the same records, or staff ask for live lists.

The question: should Remy ID's GUI be rewritten on [fate](https://github.com/nkzw-tech/fate) (`@nkzw/fate`,
`react-fate`, `void-fate`, all 3.5.0)? The alternative is Void Pages' own `.server.ts` loaders, actions and `Link`
prefetch, calling the oRPC router in-process. Either way, every capability stays one contract procedure, shared by the
Web, the CLI and MCP (AGENTS.md).

## Recommendation

**Use loaders now. Fate can come later, or never.** The prototype shows fate works on this stack and keeps the
contract rule. But what fate adds over loaders is a normalized cache shared across pages, per-component masking, live
rows and optimistic updates. None of that is something Remy ID's pages need today:

- one or two staff use them;
- each page is mostly one list;
- nothing on one page shows another page's records.

What fate costs is real and recurring:

- a second transport (`/fate`, `/fate-live`);
- a generated client;
- two Vite workarounds (below);
- entity plumbing for every procedure;
- a Durable Object if live is wanted;
- a library that ships a major version about every month.

Loaders give the part that matters: server-rendered first data with no skeleton and no `useEffect` loading. They do it
with code Remy ID already has (`createRouterClient`, as in `src/app/rest-face.ts`).

The prototype's evidence partly challenges this. Fate is **not** more code per page once its server exists. The
prototype page is 479 lines against the old page's 539, and the old page also does delete and merge. On top of that,
fate needs about 680 lines of shared server, entities and views, all written once. That shared code is exactly what a
second, third and fourth page would reuse. So fate pays off only if Remy ID grows pages that share entities: an account
page and an admin page showing the same sessions, or an app list showing its clients. The trigger to revisit is listed
under _Later_.

## What the prototype proves

The prototype is `/admin/fate/users`, inside the `/admin/**` page gate, next to the real `/admin/users`.

- **Server-rendered first data.** `users.server.ts` runs the page's one fate request in-process with `prefetchPage`.
  The HTML arrives with 25 users, the counts and the actions. In Chrome the page loads with **no** `/fate` request: it
  hydrates from the snapshot. The only requests are the live stream's.
- **The contract rule holds.** Every fate source and mutation calls `createRouterClient(router, { context })` with the
  request's session (`src/fate/context.ts`). It never touches the database. Over `/fate`:
  - anonymous gets `UNAUTHORIZED`;
  - a member gets `FORBIDDEN`, from the router's own scope check;
  - a cross-origin staff write is refused;
  - staff writes land in `audit_log` as `user.sessions_revoked`, `user.disabled` and `user.enabled`, exactly like
    `/api/rpc`.

  `tests/fate-users.test.ts` pins this down on Void's local D1 (4 tests). The CLI and MCP are unchanged.

- **Masking comes from the contract, with no hand-copied field lists.** The server data views are
  `fieldsOf(AdminUserSchema)` and friends (`src/fate/entities.ts`). Each component selects its own fields
  (`src/fate/views.ts`) against types derived from the zod output. A field the contract drops becomes a type error.
  Answers are masked at run time too: a list asking for `id, email, activeSessions` gets only those fields.
- **Actions are the same procedures.** `fate.actions.users.revokeSessions`, `users.disable` and `users.enable`, each
  used through React's `useActionState`. Each resolver is `ctx.rpc.users.X(input)`, and its input schema is the
  contract's. A procedure's output becomes a result entity keyed by `userId`, with a `reference` to the `AdminUser`.
  So one answer both fills the success line and refreshes the row in the cache, with no list reload. Clicking "Revoke"
  in Chrome changed the row to "0 sessions" and showed "Signed … out everywhere: removed 2 sessions…".
- **Live rows work, but only for writes fate itself makes.** Disabling a user through `/fate` from another client
  turned the open tab's row "Disabled" in about a second. Enabling the same user through `/api/rpc` (the path of the
  old pages, the CLI and MCP) left the tab stale. The counts line never updates live; it's a different entity.

## Live updates: needed at all?

No, not now. Live is the only reason the prototype needs `void/live`, and `void/live` is what adds the Durable Object.

- **Cost.** Void infers a live-stream Durable Object from `void/live` in `src/`. Its migration (`live-v1`) needs
  `--atomic`, and production can't be rolled back past it. That is why fate was left out of the 2026-12-24 deploy.
- **Coverage.** A live row is only as fresh as the writes that publish. Today only fate's own resolvers publish. Live
  done right means publishing from the shared oRPC middleware (`src/app/rpc.ts`), so every write publishes: CLI, MCP,
  REST face and old pages. Each write would also need a map from procedure to the entity ids it changed.
- **Limits.** One live connection carries at most 256 subscriptions. A page of users holds up to 200 rows (`PAGE_MAX_LIMIT`)
  plus the counts and viewer, so live per row sits at the edge. Live lists would need connection topics instead.
- **Need.** One or two staff, rare concurrent edits, and a Refresh button that refetches without a reload. Your own
  actions already refresh the rows they change, through the mutation's answer.

If live is ever wanted:

1. Publish in the oRPC middleware first.
2. Subscribe per list, not per row.
3. Take the Durable Object migration as a one-way, owner-approved step.

## Fate against Void loaders

| Need                                    | Void loaders + actions                                                                                                                       | fate                                                                                                   |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| First data in the HTML                  | `.server.ts` loader calls `createRouterClient(router, …)`                                                                                    | `prefetchPage` + `FatePage` (same in-process call, through fate)                                       |
| Navigation and `Link` prefetch          | Built in; `c.isClientNavigation()`, `clientProps`                                                                                            | `prefetchPage` skips client navigations, and the browser asks `/fate`; a page `prefetch` can warm fate |
| Writes                                  | `rpc.*` from the page (as today) or a page action; then `router.refresh()` reruns the loader                                                 | `fate.actions.<procedure>` + `useActionState`; the answer patches the cache, so nothing reruns         |
| Data shared across pages and components | Props per page; no shared cache                                                                                                              | Normalized cache by type and id, with masking per component                                            |
| Live                                    | None (Refresh)                                                                                                                               | `useLiveView` over `void/live` (a Durable Object), only for writes that publish                        |
| New moving parts                        | Effectively none: the in-process caller is a few lines like the REST face (`layout.server.ts` loaders wait on Void #882, page loaders don't) | Vite plugin, generated client, `/fate` + `/fate-live`, entity/source registry, result entities         |
| Upgrade exposure                        | Void only                                                                                                                                    | Void, plus three fate packages pinned together                                                         |

## How each page would move

The order is the same on either path, and loaders come first.

- **`/sign-in`** stays a client page around Better Auth. Email code, Google, Apple, Turnstile and the signed
  `oauth_query` continuation are protocol: they must hit Better Auth's endpoints, not a fate mutation or a contract
  procedure. Fate (or a loader) could serve only `public.config`, the providers to show, so the page stops flashing.
  Nothing else changes.
- **`/consent`** is the same story. The consent decision is Better Auth's OAuth provider flow under the signed
  `oauth_query`. A loader can render the client's name and the requested scopes server-side. The accept and deny calls
  stay `authClient`.
- **`/account`** reads move to a loader: `account.me`, sessions, sign-in methods. Writes stay contract procedures
  (profile, revoke session). Linking stays Better Auth's flow. A fate context would also need the `account` port the
  account procedures use (`src/app/account-auth.ts`); `src/fate/context.ts` doesn't pass it yet.
- **`/admin/users`** has a loader for the list and counts. Writes stay `rpc.users.*`, followed by `router.refresh()`.
  The fate prototype shows the fate version.
- **`/admin/apps`, `/admin/clients`, `/admin/keys`** are a list and a few actions each. Loader plus refresh.
- **`/admin/audit`** uses a loader with the filters and the page in the query string. Fate's connection lists would
  help here only with infinite scroll.
- **`/admin/setup`** gets a loader for the statuses. The wizard's long-running steps (Google, Apple, Cloudflare) stay
  actions with their own progress. Fate adds nothing here.
- **Root layout (viewer)** keeps its `useEffect` until `layout.server.ts` loaders land (Void #882). Then the viewer
  comes from a layout loader, and so does fate's `userId`, if fate comes.

## What goes and what stays

- **Goes**, on either path:
  - browser `rpc.*` _reads_ in pages;
  - `useAdminData` and its `useEffect` loading (`src/components/AdminKit.tsx`);
  - first-load skeletons (`ListSkeleton`);
  - the viewer `useEffect`, once #882 lands.
- **Stays:**
  - the contract, scopes and the shared `authorize`;
  - the REST face, MCP and the CLI;
  - `src/lib/rpc-client.ts` for the CLI and for writes;
  - `admin-catalog` labels;
  - Better Auth's client for sign-in, sign-out and consent.
- **New, on either path:** a server-side caller for loaders (the same few lines as `src/fate/context.ts`, minus fate),
  and times that render identically on the server and during hydration (below).

## Quirks found (Void 1.20, fate 3.5.0)

- **Vite pre-bundles `void-fate` for the Worker, and that breaks it.** The pre-bundle swallows fate's client stub, and
  every fate page fails with "@nkzw/fate/client is generated by the fate Vite plugin". The fix is
  `environments: { void_worker: { optimizeDeps: { exclude: ["void-fate"] } } }`. fate's own example most likely never hits this, because it resolves `void-fate` from monorepo source. `ssr.noExternal`, which the example sets, does not help.
- **The plugin config from fate's docs is right:** `fate({ module, transport: "void" })` from `react-fate/vite`. It
  imports the server module in Node at build start, so `src/fate/server.ts` loads the router lazily, inside the
  request context.
- **The generated client fails `tsc` here as a `.ts` file**, because Bun's `typeof fetch` wants `preconnect`. It is
  written as `src/fate/client.generated.d.ts` instead, which `skipLibCheck` skips. It is listed in the lint and fmt
  ignore patterns, and `module` is extensionless so the generated import passes `tsc`.
- **A resolver whose options type names `selection` loses its input and output types** in `InferFateAPI`. Every
  `.with()` result then becomes `{}`. The fix is to type the options with `select` and `selectionArgs`, as fate's
  example does.
- **Server-rendered times are formatted in the Worker's time zone, the browser's are local.** React then rejects the
  server HTML and re-renders from scratch, and fate refetches the whole page request. This hits loaders too, the first
  time any page renders data on the server. Times must render in UTC until mounted (`useWhen` in the prototype page).
- **During SSR, fate's generated client calls the fate server in-process** with a synthetic `Request` that has no
  cookies. The session still works, because `sessionCredential()` reads Void's ambient request.
- **`/fate` is outside `src/middleware/00.database.ts`'s bookmark paths**, so a read right after a write may hit a
  stale replica. Fate would need `/fate/**` added there.
- **An action's success line must live outside the button it replaces.** Revoke hides once there is nothing to revoke,
  so its component stays mounted while the viewer holds the scope.
- **Reading one `AdminUser` by id goes through `users.list`** with the id as the search term, keeping exact matches.
  Fate would want a `users.get({ ids })` procedure, and one `get` per entity it normalizes.

## Risks of fate

- **Pace.** 90 releases since 2025-12-04, 26 of them in December 2026. Majors came on 2026-05-14 (1.0), 2026-11-11
  (2.0) and 2026-12-17 (3.0), then 3.1 to 3.5 within six days. Every upgrade means three packages in lockstep,
  regenerating the client, and re-checking both workarounds above.
- **One maintainer** (cpojer) on npm for all three packages.
- **Two of the three quirks above are integration bugs** a minor release could fix or bring back. `void-fate` is new
  (peer `void >= 1.17`).
- **Void's own admin uses fate differently:** `createHonoFateHandler`, a committed generated client, and one record per
  page with opaque fields. It doesn't use `void-fate` or normalize per row, so this repo would be on the less-trodden
  path.

## Order and sizes

**Loaders now** (S is under half a day, M is a day):

1. Server-side caller for loaders, the `createRouterClient` helper with the request's session and env: S.
2. A `useWhen` time rule in `AdminKit`, so server and client render the same text: S.
3. Admin pages one at a time, each with a loader, writes followed by `router.refresh()`, and `useAdminData` deleted:
   keys, audit, apps, clients (S each), users (S), setup (M).
4. `/account`, with reads in a loader: M.
5. `/sign-in` with `public.config`, and `/consent` with the client name and scopes, each in a loader: S each. Flows
   are unchanged.
6. Root layout viewer, when Void #882 lands: S.

**Fate later**, only if pages start sharing entities or live becomes a must:

1. A `get({ ids })` procedure per normalized entity: S each.
2. Live publishing in the oRPC middleware, plus the procedure-to-entity map: M.
3. `/fate/**` in the bookmark middleware; the fate client in the root layout with `userId`: S.
4. Port the pages: M each.
5. Owner decision on the Durable Object migration: one-way.

## Draft AGENTS.md rules for a fate GUI

Checked against fate 3.5.0's APIs and the prototype.

- **Pages read app data only through fate views.**
  - Use `useView` / `useListView` / `usePageRequest` / `useLiveView`, with views from `src/fate/views.ts`, and pass
    `ViewRef<'Type'>` props between components.
  - Never `useQuery`, `fetch` or `rpc.*` reads in pages.
  - A component reads only the fields its own view selects.
- **fate's server never reads the database.**
  - Every source and mutation in `src/fate/server.ts` calls the oRPC router through `ctx.rpc`
    (`createRouterClient`, `src/fate/context.ts`), with the request's caller.
  - No `void/db` and no SQL in `src/fate`.
  - A router error maps to `FateRequestError` with the same code.
- **Shapes come from the contract.**
  - Server data views are `fieldsOf(<contract schema>)`.
  - A procedure output that isn't an entity becomes a result entity, keyed by the id it changed, with a `reference`
    to that entity.
  - Mutation `input` is the contract's input schema.
  - Resolver options are typed with `select` and `selectionArgs`.
- **Writes are actions named after their procedure:** `fate.actions.users.revokeSessions` with React's
  `useActionState` (or `useFateAction`), and `.with(View)` for the answer. There is no second write path.
- **Full page loads render on the server.** A `.server.ts` loader returns `prefetchPage(c, (fate) =>
  fate.request(<the page's request>))`. The page wraps its content in `FatePage`. Loader and page share one request
  builder.
- **Live only where every write publishes.** Publishing lives in the shared oRPC middleware, not in fate resolvers.
  Subscriptions pass `live.authorize` (`canRead()`).
- **Server HTML matches the first browser render.** Times and other zone- or locale-dependent text use the
  hydration-safe helper.
- **`src/fate/client.generated.d.ts` is written by the Vite plugin.** Never edit it.
- **Upgrade the fate packages together,** pinned exactly, in their own change: `bun run check` plus a signed-in load of
  a fate page.

## fate and fbtee

[fbtee](https://github.com/nkzw-tech/fbtee) is cpojer's continuation of Facebook's FBT. It is MIT licensed, at 7.0.0,
with 50 releases and 8 majors since 2024-12-11, the same single maintainer, and peer `react ^19`.

- **fate doesn't need fbtee.** No fate package depends on it or mentions it. fate handles data and fbtee handles
  strings, and they meet only in a component's JSX. fate works with Paraglide: the prototype page sits in the same app,
  and `m.*()` calls work in any fate component.
- **What fbtee gives that Paraglide doesn't:**
  - strings inline in JSX (`<fbt desc="…">`), with no keys, extracted by a compiler (`fbtee collect`);
  - plural, gender, pronoun, enum and list forms inside one message;
  - per-message fallback chains (`fr-CA` → `fr` → source);
  - scoped runtimes;
  - `runWithFbtee` per request in Workers;
  - a bundled translation skill for agents.
- **What Paraglide gives that fbtee doesn't:**
  - typed message functions (`m.key(params)`), whose missing keys and parameters are type errors;
  - per-message tree-shaking with no runtime catalogs to preload;
  - no compile step inside JSX, so the same messages serve `src/auth.ts` (emails), `src/lib/consent-text.ts` and the
    locale middleware without React;
  - the inlang project files the 27 locales already live in.

  Both leave numbers, dates, RTL and Bengali digits to `Intl` and the app.

- **What a switch costs:** 194 keys × 27 locales.
  - Every string has to be rewritten inline with a description.
  - Existing translations have to be carried over to fbtee's hashes, which come from text plus description, so it
    takes a one-off mapping script.
  - The server-side uses move to `fbs` / `runWithFbtee`.
  - A second compile plugin goes in front of React's.
  - It adds a fast-moving, single-maintainer dependency.
- **Recommendation: stay on Paraglide.** Switching buys nothing fate needs, and Remy ID's strings are few and stable.
  Revisit only if the whole nkzw stack is adopted for some other reason.

## What's in the tree now

The prototype was added beside the existing GUI; nothing in the existing GUI changed.

- **Prototype files:** `src/fate/{entities,context,server,views,live}.ts`, the generated
  `src/fate/client.generated.d.ts`, `src/pages/admin/fate/{layout.tsx,users.tsx,users.server.ts}`,
  `src/routes/fate.ts`, `src/routes/fate-live.ts`, and `tests/fate-users.test.ts`.
- **Config:** the `fate()` plugin, the `void_worker` `optimizeDeps` exclude, and the generated file in the lint and fmt
  ignore patterns (`vite.config.ts`). The fate routes are listed as protocol routes in `tests/unity.test.ts` and
  `AGENTS.md`.
- **Hazard:** while `src/fate/live.ts` imports `void/live`, every deploy ships the Durable Object. Before the next
  deploy, the owner chooses one of two:
  - take the prototype out of `src/` and keep it on a branch;
  - keep it without live: delete `src/fate/live.ts` and `src/routes/fate-live.ts`, and use `useView` instead of
    `useLiveView`.

## Later

- Revisit fate when two pages show the same records (for example, sessions on `/account` and `/admin/users`), when
  staff ask for live lists, or when fate's release pace settles (a quarter without a major).
