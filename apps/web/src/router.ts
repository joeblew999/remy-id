import { implement } from "@orpc/server";
import { requireUser } from "@joeblew999/remy-id-client/void";
import type { RemyRpcContext } from "@joeblew999/remy-id-client/void";
import { and, db, desc, eq } from "void/db";
import { notes } from "@schema";
import { appContract } from "../../contract";
import { appTarget } from "../targets";

const os = implement(appContract).$context<RemyRpcContext>();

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
    return {
      sub: user.sub,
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
});
