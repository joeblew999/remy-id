// A fake Sigillo (plans/secrets.md) for cli/sigillo.ts and what is built on it: the REST paths and
// rules of Sigillo 0.15.0 (app/src/api.ts, app/src/db.ts at tag sigillo@0.15.0). A `sig_…` token
// belongs to one project and maybe some of its environments; in the secrets paths the project part
// is not read (the token's project is) and the environment is its id or slug; DELETE answers ok
// even when there was no such secret; secrets are an append-only log (`events`), so old values
// stay. Tests never hit the network.

export interface FakeSigilloProject {
  readonly id: string;
  readonly name: string;
  /** Environment slug → its secrets. */
  readonly environments: Map<string, Map<string, string>>;
}

export interface FakeSigillo {
  fetch(url: string, init: RequestInit): Promise<Response>;
  projects: Map<string, FakeSigilloProject>;
  /** Every request, as `METHOD path` (no bodies, so no values). */
  requests: Array<string>;
  /** The append-only log: every set and delete, oldest first. */
  events: Array<{ project: string; environment: string; name: string; op: "set" | "delete" }>;
  /** Adds a project with these environments; returns its token. */
  addProject(name: string, environments: ReadonlyArray<string>, limitTo?: Array<string>): string;
  /** The secrets of one environment (for assertions). */
  secrets(project: string, environment: string): Record<string, string>;
  /** The next answer to any request is this status (a broken Sigillo). */
  failNext?: number;
}

export const FAKE_SIGILLO_ORIGIN = "https://sigillo.test";

export function fakeSigillo(): FakeSigillo {
  const projects = new Map<string, FakeSigilloProject>();
  const tokens = new Map<string, { project: string; environments: Array<string> | null }>();
  const requests: Array<string> = [];
  const events: FakeSigillo["events"] = [];
  let ids = 0;
  const envIds = new Map<string, string>();

  function envId(project: string, slug: string): string {
    const key = `${project}/${slug}`;
    let id = envIds.get(key);
    if (!id) {
      id = `env${++ids}`;
      envIds.set(key, id);
    }
    return id;
  }

  const fake: FakeSigillo = {
    projects,
    requests,
    events,
    addProject(name, environments, limitTo) {
      const id = `prj${++ids}`;
      projects.set(name, {
        id,
        name,
        environments: new Map(environments.map((slug) => [slug, new Map<string, string>()])),
      });
      for (const slug of environments) {
        envId(name, slug);
      }
      const token = `sig_${name}_${ids}`;
      tokens.set(token, { project: name, environments: limitTo ?? null });
      return token;
    },
    secrets(project, environment) {
      return Object.fromEntries(projects.get(project)?.environments.get(environment) ?? []);
    },
    async fetch(url, init) {
      const method = init.method ?? "GET";
      const parsed = new URL(url);
      requests.push(`${method} ${parsed.pathname}`);
      if (fake.failNext) {
        const status = fake.failNext;
        fake.failNext = undefined;
        return Response.json({ error: "broken" }, { status });
      }
      const auth = new Headers(init.headers).get("authorization") ?? "";
      const token = tokens.get(auth.replace(/^Bearer /, ""));
      if (!token) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      const project = projects.get(token.project);
      if (!project) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      const allowed = [...project.environments.keys()].filter(
        (slug) => !token.environments || token.environments.includes(slug),
      );
      if (method === "GET" && parsed.pathname === "/api/v0/projects") {
        return Response.json({
          projects: [
            {
              id: project.id,
              orgId: "org1",
              name: project.name,
              orgName: "Org",
              createdAt: 0,
              updatedAt: 0,
              environments: allowed.map((slug) => ({
                id: envId(project.name, slug),
                projectId: project.id,
                name: slug,
                slug,
                description: "",
                createdAt: 0,
                updatedAt: 0,
              })),
            },
          ],
        });
      }
      const match =
        /^\/api\/v0\/projects\/[^/]+\/environments\/([^/]+)\/secrets(?:\/([^/]+))?$/.exec(
          parsed.pathname,
        );
      if (!match?.[1]) {
        return Response.json({ error: "not found" }, { status: 404 });
      }
      const ref = decodeURIComponent(match[1]);
      const slug = [...project.environments.keys()].find(
        (s) => s === ref || envId(project.name, s) === ref,
      );
      const store = slug ? project.environments.get(slug) : undefined;
      if (!slug || !store) {
        return Response.json(
          { error: "token does not have access to this environment" },
          { status: 403 },
        );
      }
      if (!allowed.includes(slug)) {
        return Response.json(
          { error: "token is scoped to a different environment" },
          { status: 403 },
        );
      }
      const name = match[2] ? decodeURIComponent(match[2]) : undefined;
      const log = (n: string, op: "set" | "delete") =>
        events.push({ project: project.name, environment: slug, name: n, op });
      if (method === "GET" && name === "download") {
        if (parsed.searchParams.get("format") !== "json") {
          return new Response("A='1'\n");
        }
        return Response.json(Object.fromEntries(store));
      }
      if (method === "GET" && name) {
        const value = store.get(name);
        return value === undefined
          ? Response.json({ error: "not found" }, { status: 404 })
          : Response.json({
              id: "s1",
              name,
              value,
              environmentId: ref,
              createdAt: 0,
              updatedAt: 0,
            });
      }
      if (method === "DELETE" && name) {
        store.delete(name);
        log(name, "delete");
        return Response.json({ ok: true, name });
      }
      if (method === "PUT" && !name) {
        const body: unknown = JSON.parse(String(init.body));
        const secrets =
          typeof body === "object" && body !== null && "secrets" in body ? body.secrets : null;
        if (typeof secrets !== "object" || secrets === null) {
          return Response.json({ error: "bad body" }, { status: 400 });
        }
        for (const [key, value] of Object.entries(secrets)) {
          store.set(key, String(value));
          log(key, "set");
        }
        return Response.json({ ok: true, environmentId: ref, secrets: Object.keys(secrets) });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  };
  return fake;
}
