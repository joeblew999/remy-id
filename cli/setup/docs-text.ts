// The /docs pages as plain text, for agents and tools (plans/product.md stage 6): each page's
// markdown at its address plus `.md` (`/docs.md` for the overview, `/docs/<page>.md` for the rest)
// and every page in one file at `/llms-full.txt`, as public/llms.txt points to.
//
// Made from src/pages/docs/*.md at build time and served as static files, not by a route:
// `docsTextPlugin()` (vite.config.ts) emits them into the client build, and serves the same text
// from the dev server. What a page's markdown carries for the site alone (frontmatter, the
// <script> block that loads an island, the island's tag) is left out. tests/docs.test.ts checks
// the files and fetches each one from the built site.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "vite";

export interface DocsTextFile {
  /** Where it is served, without the leading slash: `docs.md`, `docs/add-sign-in.md`, `llms-full.txt`. */
  fileName: string;
  source: string;
}

interface DocsPage {
  slug: string;
  order: number;
  description: string;
  body: string;
}

const FRONTMATTER = /^---\n([\s\S]*?)\n---\n/;
/** The <script> block that loads an island page's islands (@void/md takes it out before rendering). */
const SCRIPT_BLOCK = /^<script\b[^>]*>[\s\S]*?^<\/script>[ \t]*$/gm;
/** An island's tag on a line of its own (`<DocsTry />`): the site's, with no text in it. */
const ISLAND_TAG = /^<[A-Z][A-Za-z0-9]*(?:\s[^>]*)?\/>\s*$/gm;

function field(frontmatter: string, name: string): string {
  return new RegExp(`^${name}: (.+)$`, "m").exec(frontmatter)?.[1]?.trim() ?? "";
}

function readPage(docsDir: string, name: string): DocsPage {
  // An island page starts with its <script> block, then its frontmatter (@void/md's order).
  const raw = readFileSync(join(docsDir, name), "utf8").replaceAll(SCRIPT_BLOCK, "").trimStart();
  const frontmatter = FRONTMATTER.exec(raw)?.[1] ?? "";
  const order = Number(field(frontmatter, "order"));
  const body = raw
    .replace(FRONTMATTER, "")
    .replaceAll(ISLAND_TAG, "")
    .replaceAll(/\n{3,}/g, "\n\n")
    .trim();
  return {
    slug: name.slice(0, -".md".length),
    order: Number.isFinite(order) && field(frontmatter, "order") ? order : Number.MAX_SAFE_INTEGER,
    description: field(frontmatter, "description"),
    body,
  };
}

/** The address a page is served at: `/docs` for the overview, `/docs/<page>` for the rest. */
export function docsPagePath(slug: string): string {
  return slug === "index" ? "/docs" : `/docs/${slug}`;
}

/** Every page's text file and llms-full.txt, in the docs list's order. */
export function docsTextFiles(docsDir: string): Array<DocsTextFile> {
  const pages = readdirSync(docsDir)
    .filter((name) => name.endsWith(".md"))
    .map((name) => readPage(docsDir, name))
    .sort((a, b) => a.order - b.order || a.slug.localeCompare(b.slug));
  const files = pages.map((page) => ({
    fileName: `${docsPagePath(page.slug).slice(1)}.md`,
    source: `${page.body}\n`,
  }));
  const overview = pages.find((page) => page.slug === "index");
  const full = [
    "# Remy ID documentation, in full",
    "",
    ...(overview?.description ? [`> ${overview.description}`, ""] : []),
    "Every page of the documentation in one file, in order. Links are relative to the site that serves this file;",
    "each page is also served on its own at its address followed by `.md`.",
    "",
    ...pages.flatMap((page) => ["---", "", `Page: ${docsPagePath(page.slug)}`, "", page.body, ""]),
  ].join("\n");
  return [...files, { fileName: "llms-full.txt", source: full }];
}

const CONTENT_TYPE: Record<string, string> = {
  md: "text/markdown; charset=utf-8",
  txt: "text/plain; charset=utf-8",
};

/** The Vite plugin: the files in the client build, and from the dev server as the pages change. */
export function docsTextPlugin(docsDir: string): Plugin {
  return {
    name: "remy-id:docs-text",
    generateBundle() {
      // Static files belong to the browser's build only, not the Worker's.
      if (this.environment.name !== "client") {
        return;
      }
      for (const file of docsTextFiles(docsDir)) {
        this.emitFile({ type: "asset", fileName: file.fileName, source: file.source });
      }
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = (req.url ?? "").split("?")[0] ?? "";
        const file = docsTextFiles(docsDir).find((f) => `/${f.fileName}` === path);
        if (!file || (req.method !== "GET" && req.method !== "HEAD")) {
          next();
          return;
        }
        res.setHeader(
          "content-type",
          CONTENT_TYPE[file.fileName.split(".").pop() ?? ""] ?? "text/plain",
        );
        res.end(req.method === "HEAD" ? undefined : file.source);
      });
    },
  };
}
