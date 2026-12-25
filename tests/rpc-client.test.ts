// The shared oRPC client (src/lib/rpc-client.ts) sends again a request no procedure answered: an
// HTML 5xx from Cloudflare's edge or a Worker refusing before the contract runs. A procedure's own
// failure (JSON) is never sent again.
import { describe, expect, it } from "vite-plus/test";
import { memoryBookmarks } from "../src/lib/db-bookmark";
import { createRpcClient, unansweredByContract } from "../src/lib/rpc-client";

const ORIGIN = "https://remy-id.test";
const HTML_500 = () =>
  new Response("<html>Internal Server Error</html>", {
    status: 500,
    headers: { "content-type": "text/html;charset=utf-8" },
  });
const ORPC_OK = () =>
  new Response(JSON.stringify({ json: { readiness: [] } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
const ORPC_FAILED = () =>
  new Response(
    JSON.stringify({
      json: { defined: false, code: "INTERNAL_SERVER_ERROR", status: 500, message: "x" },
    }),
    { status: 500, headers: { "content-type": "application/json" } },
  );

function clientAnswering(answers: Array<() => Response>, signWith?: string) {
  const sent: Array<Headers> = [];
  const client = createRpcClient(ORIGIN, {
    bookmarks: memoryBookmarks(),
    retryDelaysMs: [0, 0],
    ...(signWith ? { signWith } : null),
    fetch: async (_url, init) => {
      sent.push(new Headers(init.headers));
      const next = answers.shift();
      if (!next) {
        throw new Error("no answer left");
      }
      return next();
    },
  });
  return { client, sent };
}

describe("requests no procedure answered", () => {
  it("tells an HTML 5xx from a procedure's JSON failure", () => {
    expect(unansweredByContract(HTML_500())).toBe(true);
    expect(unansweredByContract(ORPC_FAILED())).toBe(false);
    expect(unansweredByContract(new Response("", { status: 404 }))).toBe(false);
  });

  it("sends again, up to twice, and signs each try again", async () => {
    const { client, sent } = clientAnswering(
      [HTML_500, HTML_500, ORPC_OK],
      "remy-id-rpc-client-test-secret-0123456789abcdef",
    );
    await expect(client.setup.status({})).resolves.toEqual({ readiness: [] });
    expect(sent).toHaveLength(3);
    // Headers iterate in name order already.
    const signatures = sent.map((headers) => [...headers.entries()].join("|"));
    expect(new Set(signatures).size).toBe(3);
  });

  it("gives up after the third HTML 5xx, and never repeats a procedure's own failure", async () => {
    const edge = clientAnswering([HTML_500, HTML_500, HTML_500]);
    await expect(edge.client.setup.status({})).rejects.toThrow();
    expect(edge.sent).toHaveLength(3);
    const failed = clientAnswering([ORPC_FAILED]);
    await expect(failed.client.setup.status({})).rejects.toThrow();
    expect(failed.sent).toHaveLength(1);
  });
});
