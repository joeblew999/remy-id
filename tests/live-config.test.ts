// cli/live-config.ts: the CLI reads a deploy's public config through oRPC `public.config`, and
// falls back to the legacy GET /api/config only when that deploy has no such procedure (404).
import { describe, expect, it } from "vite-plus/test";
import { readLiveConfig } from "../cli/live-config";

const ORIGIN = "https://remy-id.example.test";
const SERVED = {
  turnstileSiteKey: "0x4AAA",
  emailOtpEnabled: true,
  googleEnabled: true,
  appleEnabled: false,
};

type Route = (url: string, init: RequestInit) => Response;

function fakeFetch(route: Route) {
  const seen: Array<string> = [];
  const send = async (url: string, init: RequestInit) => {
    seen.push(`${init.method ?? "GET"} ${new URL(url).pathname}`);
    return route(url, init);
  };
  return { send, seen };
}

describe("readLiveConfig", () => {
  it("asks public.config over oRPC", async () => {
    const { send, seen } = fakeFetch(() => Response.json({ json: SERVED }));
    await expect(readLiveConfig(ORIGIN, send)).resolves.toEqual({
      ok: true,
      config: SERVED,
      via: "rpc",
    });
    expect(seen).toEqual(["POST /api/rpc/public/config"]);
  });

  it("falls back to GET /api/config on a deploy without public.config", async () => {
    const older = { turnstileSiteKey: null, googleEnabled: false };
    const { send, seen } = fakeFetch((url) =>
      new URL(url).pathname === "/api/config"
        ? Response.json(older)
        : new Response("Not Found", { status: 404 }),
    );
    await expect(readLiveConfig(ORIGIN, send)).resolves.toEqual({
      ok: true,
      config: older,
      via: "legacy",
    });
    expect(seen).toEqual(["POST /api/rpc/public/config", "GET /api/config"]);
  });

  it("does not fall back for other errors, and never throws", async () => {
    const { send, seen } = fakeFetch(() =>
      Response.json(
        { json: { defined: false, code: "INTERNAL_SERVER_ERROR", message: "boom" } },
        { status: 500 },
      ),
    );
    await expect(readLiveConfig(ORIGIN, send)).resolves.toEqual({ ok: false, problem: "boom" });
    expect(seen).toEqual(["POST /api/rpc/public/config"]);
    const down = await readLiveConfig(ORIGIN, () => Promise.reject(new Error("offline")));
    expect(down.ok).toBe(false);
  });
});
