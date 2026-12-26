import { defineConfig } from "void/config";
import { appTarget } from "./targets";

const target = appTarget();

export default defineConfig({
  sourceDir: "src",
  routing: {
    isr: false,
  },
  head: {
    title: "Remy App",
    meta: [{ name: "viewport", content: "width=device-width, initial-scale=1" }],
  },
  database: { readReplication: false },
  worker: {
    compatibility_date: "2026-03-24",
    vars: {
      REMY_APP_TARGET: target.name,
      REMY_ID_ISSUER: target.issuer,
      REMY_ID_AUDIENCE: target.audience,
      REMY_ID_CLIENT_ID: target.clientId,
    },
  },
  cloudflare: {
    name: target.workerName,
    workers_dev: true,
    preview_urls: false,
    d1_databases: [
      {
        binding: "DB",
        database_name: target.d1Name,
        migrations_dir: "./src/db/migrations",
      },
    ],
    r2_buckets: [
      {
        binding: "STORAGE",
        bucket_name: "remy-id-media",
      },
    ],
  },
});
