// cli/live-config.ts: the CLI reads a deploy's public config through oRPC `public.config` only (the
// legacy GET /api/config fallback went with plans/scopes.md step 12).
import { describe, expect, it } from "vite-plus/test";
import { readLiveConfig } from "../cli/lib/live-config";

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
    await expect(readLiveConfig(ORIGIN, send)).resolves.toEqual({ ok: true, config: SERVED });
    expect(seen).toEqual(["POST /api/rpc/public/config"]);
  });

  it("reports a deploy without public.config as a problem, asking nothing else", async () => {
    const { send, seen } = fakeFetch(() => new Response("Not Found", { status: 404 }));
    const live = await readLiveConfig(ORIGIN, send);
    expect(live.ok).toBe(false);
    expect(seen).toEqual(["POST /api/rpc/public/config"]);
  });

  it("reports other errors with their message, and never throws", async () => {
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
