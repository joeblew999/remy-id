// cli/cloudflare-api.ts reads Cloudflare's answers as they really come: some endpoints (Workers
// domains, Queues) send `"errors": null` rather than `[]`, and the first real remove-all on staging
// (2026-12-24) read those good answers as "HTTP 200" failures.
import { describe, expect, it } from "vite-plus/test";
import { cloudflareApi, listAll } from "../cli/cloudflare/cloudflare-api";

const env = { CLOUDFLARE_API_TOKEN: "test-token", CLOUDFLARE_ACCOUNT_ID: "acct" };

function answering(body: unknown) {
  return cloudflareApi(env, async () => Response.json(body));
}

describe("the Cloudflare API envelope", () => {
  it('lists an answer whose "errors" and "messages" are null', async () => {
    const api = answering({
      result: [{ queue_name: "remy-id-staging-notices" }],
      success: true,
      errors: null,
      messages: null,
      result_info: { page: 1, per_page: 100, count: 1, total_count: 1 },
    });
    expect(api).not.toBeNull();
    const listed = await listAll(api!, "/accounts/acct/queues");
    expect(listed).toEqual({ items: [{ queue_name: "remy-id-staging-notices" }] });
  });

  it("still reports a real failure with its message", async () => {
    const api = cloudflareApi(env, async () =>
      Response.json(
        { result: null, success: false, errors: [{ message: "No access" }] },
        { status: 403 },
      ),
    );
    expect(await listAll(api!, "/accounts/acct/queues")).toEqual({ error: "HTTP 403: No access" });
  });
});
