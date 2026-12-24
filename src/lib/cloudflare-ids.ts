// The D1 database and KV namespace ids Cloudflare gave each target's names (src/lib/deploy-targets.ts
// derives the names). Written by the Setup CLI, never by hand (cli/cloudflare-ids.ts): before each
// deploy it looks the names up on Cloudflare and records what they resolve to, and removing an
// environment clears its entry. Commit it when it changes.
//
// Why every command needs them, not only a deploy: void.lock.json holds whichever target ran last,
// and Void keeps an id it recorded unless void.config.ts names one (reference/config.md,
// `cloudflare`). Without the active target's ids here, a command on one target could carry the
// other target's D1 id under its own database name. Production never switches: its deploy stops
// when Cloudflare's database of that name has another id than the one below.
import type { CloudflareIds, DeployTargetName } from "./deploy-targets";

export const CLOUDFLARE_IDS: Readonly<Partial<Record<DeployTargetName, CloudflareIds>>> = {
  production: {
    database: "856ec34a-9158-4257-95f7-02fa29c0f4ec",
    kv: "a44d1eece0254be699723283723b8245",
  },
  staging: {
    database: "ae115065-6fc0-4c69-be2f-8145dfbb8e3e",
    kv: "1471b03cd7ef4b938f2fc233deac1bf1",
  },
};
