// oRPC `apps.*`: the "add app" item (src/lib/app-registry.ts, plans/mobile-sign-in.md). `list` and
// `check` are also the MCP tools apps_list and apps_check; `remove` is apps_remove (opt-in); add and
// update are never on a token. Access: the contract's rules (apps:read / apps:write / apps:remove).
// On a local Remy ID with `bun run fake:providers` running, Apple is the fake (src/lib/dev-providers.ts).
import { isLocalRemyId } from "../../lib/admin/admin";
import { readAppleSettings } from "../../lib/auth/apple-protocol";
import type { AppleFetch, AppleSettings } from "../../lib/auth/apple-protocol";
import { addApp, checkApp, listApps, removeApp, updateApp } from "../../lib/admin/app-registry";
import type { AppWriteContext } from "../../lib/admin/app-registry";
import type { AuditNote } from "../../lib/admin/audit";
import { devProviderFetch, devProviders } from "../../lib/auth/dev-providers";
import { remyIdEnv } from "../../lib/shared/env";
import { requestSite } from "../../lib/setup/worker-site";
import { adminOf, os, runAdminAsync } from "../rpc";
import type { AdminScope, RpcContext } from "../rpc";

interface Providers {
  appleSettings: AppleSettings | null;
  fetch: AppleFetch | undefined;
}

/** Apple's key and endpoints: the real ones, or the local fake's (local dev only). */
async function providersFor(context: RpcContext): Promise<Providers> {
  const dev = await devProviders(context.request?.url);
  if (dev) {
    return { appleSettings: dev.apple, fetch: devProviderFetch(dev) };
  }
  return { appleSettings: readAppleSettings(context.env), fetch: undefined };
}

function writeContext(
  context: RpcContext & { audit: AuditNote },
  admin: AdminScope,
  providers: Providers,
): AppWriteContext {
  const url = context.request?.url;
  return {
    env: remyIdEnv(context.env),
    actorEmail: admin.email,
    meta: admin.meta,
    audit: context.audit,
    origin: url && URL.canParse(url) ? new URL(url).origin : requestSite(url, context.env).origin,
    redirects: { local: isLocalRemyId(url) },
    appleSettings: providers.appleSettings,
  };
}

export const appsRouter = {
  list: os.apps.list.handler(({ context }) =>
    runAdminAsync(async () => {
      const providers = await providersFor(context);
      return listApps(context.env, providers.appleSettings);
    }),
  ),
  check: os.apps.check.handler(({ context, input }) =>
    runAdminAsync(async () => {
      const providers = await providersFor(context);
      return checkApp(input.id, context.env, {
        fetch: providers.fetch,
        appleSettings: providers.appleSettings,
      });
    }),
  ),
  add: os.apps.add.handler(({ context, input }) => {
    const admin = adminOf(context);
    return runAdminAsync(async () =>
      addApp(writeContext(context, admin, await providersFor(context)), input),
    );
  }),
  update: os.apps.update.handler(({ context, input }) => {
    const admin = adminOf(context);
    return runAdminAsync(async () =>
      updateApp(writeContext(context, admin, await providersFor(context)), input),
    );
  }),
  remove: os.apps.remove.handler(({ context, input }) => {
    const admin = adminOf(context);
    return runAdminAsync(async () => {
      const providers = await providersFor(context);
      return removeApp(writeContext(context, admin, providers), input.id, {
        fetch: providers.fetch,
        appleSettings: providers.appleSettings,
      });
    });
  }),
};
