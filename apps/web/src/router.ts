import { implement } from "@orpc/server";
import { requireUser } from "@joeblew999/remy-id-client/void";
import type { RemyRpcContext } from "@joeblew999/remy-id-client/void";
import { and, db, desc, eq } from "void/db";
import { devices, notes } from "@schema";
import { appContract } from "../../contract";
import { appTarget } from "../targets";

const os = implement(appContract).$context<RemyRpcContext>();

const CURRENT_MOBILE_BUNDLE_VERSION = "0.1.3";

function toPlatform(raw: string): "ios" | "android" {
  return raw === "ios" ? "ios" : "android";
}

export const appRouter = os.router({
  health: os.health.handler(() => {
    const target = appTarget();
    return {
      ok: true,
      target: target.name,
      issuer: target.issuer,
      audience: target.audience,
    };
  }),

  me: os.me.handler(({ context }) => {
    const user = requireUser(context);
    const issuerOrigin = new URL(appTarget().issuer).origin;
    return {
      sub: user.sub,
      email: user.email,
      name: user.name,
      accountUrl: `${issuerOrigin}/account`,
      clientId: user.clientId,
      scope: user.scope,
      sid: user.sid,
      canWrite: user.hasScope("write"),
    };
  }),

  notes: {
    list: os.notes.list.handler(async ({ context }) => {
      const user = requireUser(context);
      return await db
        .select({ id: notes.id, text: notes.text, createdAt: notes.createdAt })
        .from(notes)
        .where(eq(notes.userSub, user.sub))
        .orderBy(desc(notes.createdAt))
        .limit(50);
    }),

    create: os.notes.create.handler(async ({ context, input }) => {
      const user = requireUser(context);
      const row = {
        id: crypto.randomUUID(),
        userSub: user.sub,
        text: input.text,
        createdAt: Date.now(),
      };
      await db.insert(notes).values(row);
      return { id: row.id, text: row.text, createdAt: row.createdAt };
    }),

    delete: os.notes.delete.handler(async ({ context, input }) => {
      const user = requireUser(context);
      const existing = await db
        .select({ id: notes.id })
        .from(notes)
        .where(and(eq(notes.id, input.id), eq(notes.userSub, user.sub)))
        .limit(1);
      if (existing.length === 0) {
        return { deleted: false };
      }
      await db.delete(notes).where(and(eq(notes.id, input.id), eq(notes.userSub, user.sub)));
      return { deleted: true };
    }),
  },

  devices: {
    registerPush: os.devices.registerPush.handler(async ({ context, input }) => {
      const user = requireUser(context);
      const now = Date.now();
      const existing = await db
        .select({ id: devices.id })
        .from(devices)
        .where(and(eq(devices.userSub, user.sub), eq(devices.token, input.token)))
        .limit(1);
      const existingRow = existing[0];
      if (existingRow) {
        await db
          .update(devices)
          .set({ platform: input.platform, model: input.model, updatedAt: now })
          .where(eq(devices.id, existingRow.id));
        return {
          id: existingRow.id,
          platform: input.platform,
          model: input.model,
          updatedAt: now,
        };
      }
      const id = crypto.randomUUID();
      await db.insert(devices).values({
        id,
        userSub: user.sub,
        platform: input.platform,
        token: input.token,
        model: input.model,
        updatedAt: now,
      });
      return { id, platform: input.platform, model: input.model, updatedAt: now };
    }),

    list: os.devices.list.handler(async ({ context }) => {
      const user = requireUser(context);
      const rows = await db
        .select({
          id: devices.id,
          platform: devices.platform,
          model: devices.model,
          updatedAt: devices.updatedAt,
        })
        .from(devices)
        .where(eq(devices.userSub, user.sub))
        .orderBy(desc(devices.updatedAt))
        .limit(20);
      return rows.map((row) => ({
        id: row.id,
        platform: toPlatform(row.platform),
        model: row.model,
        updatedAt: row.updatedAt,
      }));
    }),

    remove: os.devices.remove.handler(async ({ context, input }) => {
      const user = requireUser(context);
      const existing = await db
        .select({ id: devices.id })
        .from(devices)
        .where(and(eq(devices.id, input.id), eq(devices.userSub, user.sub)))
        .limit(1);
      if (existing.length === 0) {
        return { removed: false };
      }
      await db.delete(devices).where(and(eq(devices.id, input.id), eq(devices.userSub, user.sub)));
      return { removed: true };
    }),
  },

  updates: {
    latest: os.updates.latest.handler(({ input }) => ({
      latestVersion: CURRENT_MOBILE_BUNDLE_VERSION,
      updateAvailable: input.currentVersion !== CURRENT_MOBILE_BUNDLE_VERSION,
      bundleUrl: null,
    })),
  },
});
