export type AppTargetName = "production" | "staging";

export interface AppTarget {
  name: AppTargetName;
  workerName: string;
  url: string;
  issuer: string;
  audience: string;
  clientId: string;
  d1Name: string;
}

const TARGETS: Record<AppTargetName, AppTarget> = {
  production: {
    name: "production",
    workerName: "remy-id-worker",
    url: "https://remy-id-worker.gedw99.workers.dev",
    issuer: "https://remy-id.ubuntusoftware.net/api/auth",
    audience: "api://remy-id-demo",
    clientId: "remy-id-demo-app",
    d1Name: "remy-id-worker-db",
  },
  staging: {
    name: "staging",
    workerName: "remy-id-worker-staging",
    url: "https://remy-id-worker-staging.gedw99.workers.dev",
    issuer: "https://remy-id-staging.ubuntusoftware.net/api/auth",
    audience: "api://remy-id-demo",
    clientId: "remy-id-demo-app",
    d1Name: "remy-id-worker-staging-db",
  },
};

declare const process: { env?: Record<string, string | undefined> } | undefined;

export function appTarget(raw?: string): AppTarget {
  let fromEnv: string | undefined;
  try {
    fromEnv = process?.env?.REMY_APP_TARGET;
  } catch {
    fromEnv = undefined;
  }
  const name = (raw ?? fromEnv)?.trim() || "production";
  if (name === "production" || name === "staging") {
    return TARGETS[name];
  }
  throw new Error(`Unknown target "${name}". Use "production" or "staging".`);
}
