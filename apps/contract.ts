/**
 * Shared oRPC contract for BOTH `apps/web` (Void server + React Web UI) and `apps/mobile`
 * (Capacitor 9 iOS/Android app).
 *
 * One contract, one type system: rename a procedure or field here and TypeScript flags the
 * backend, the Web UI, and the Mobile app at once.
 */
import { oc } from "@orpc/contract";
import { z } from "zod";

export const NoteSchema = z.object({
  id: z.string(),
  text: z.string(),
  createdAt: z.number(),
});

export type Note = z.infer<typeof NoteSchema>;

export const appContract = {
  health: oc.output(
    z.object({
      ok: z.boolean(),
      target: z.string(),
      issuer: z.string(),
      audience: z.string(),
    }),
  ),
  me: oc.output(
    z.object({
      sub: z.string(),
      clientId: z.string(),
      scope: z.string(),
      sid: z.string().nullable(),
      canWrite: z.boolean(),
    }),
  ),
  notes: {
    list: oc.output(z.array(NoteSchema)),
    create: oc.input(z.object({ text: z.string().trim().min(1).max(280) })).output(NoteSchema),
    delete: oc
      .input(z.object({ id: z.string().min(1) }))
      .output(z.object({ deleted: z.boolean() })),
  },
};

export type AppContract = typeof appContract;
