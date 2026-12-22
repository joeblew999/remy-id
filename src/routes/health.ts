// Simple liveness endpoint for deploy checks and monitoring.
export function GET(): Response {
  return Response.json({ ok: true, service: "remy-id" });
}
