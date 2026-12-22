// Simple liveness endpoint for deploy checks and monitoring.
import { defineHandler } from "void";

export const GET = defineHandler(() => Response.json({ ok: true, service: "remy-id" }));
