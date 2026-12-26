// The /docs pages (server/pages/docs/*.md, rendered by @void/md; guide/pages-routing/markdown.md): a
// list of every docs page in its frontmatter `order`, and the page's markdown in Void's content
// styles. Written for developers and operators, and in English for now (plans/product.md: a
// Paraglide translation is a follow-up); the site's own layout frames it. tests/docs.test.ts
// renders every page and checks their words and facts.
import pages from "@void/md/pages";
import type { VoidMdPage } from "@void/md/pages";
import { useRouter } from "@void/react";
import type { ReactNode } from "react";
import { cn } from "../../lib/shared/utils";
import "./docs.css";

/** Where a page sits in the list: its frontmatter `order` (pages without one go last). */
function orderOf(page: VoidMdPage): number {
  const order = page.frontmatter["order"];
  return typeof order === "number" ? order : Number.MAX_SAFE_INTEGER;
}

/** The page's name in the list: its frontmatter `nav`, else its title. */
function labelOf(page: VoidMdPage): string {
  const nav = page.frontmatter["nav"];
  return typeof nav === "string" && nav ? nav : page.title;
}

/** "/docs/" and "/docs" are the same page. */
function normalise(path: string): string {
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

const DOCS: ReadonlyArray<VoidMdPage> = (() => {
  const docs = pages.filter((page) => {
    const path = normalise(page.path);
    return path === "/docs" || path.startsWith("/docs/");
  });
  docs.sort((a, b) => orderOf(a) - orderOf(b));
  return docs;
})();

export default function DocsLayout({ children }: { children: ReactNode }) {
  const current = normalise(useRouter().path);
  return (
    <div className="flex w-full flex-col gap-6 md:flex-row md:items-start md:gap-10">
      <aside className="w-full shrink-0 border-b border-border pb-3 md:sticky md:top-20 md:w-56 md:border-b-0 md:border-r md:pb-0 md:pr-6">
        <nav aria-label="Documentation">
          <p className="mb-2 px-2.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Documentation
          </p>
          <ul className="flex gap-1 overflow-x-auto md:flex-col">
            {DOCS.map((page) => {
              const path = normalise(page.path);
              const here = path === current;
              return (
                <li key={path} className="shrink-0">
                  <a
                    href={path}
                    aria-current={here ? "page" : undefined}
                    className={cn(
                      "block rounded-md px-2.5 py-1.5 text-sm text-muted-foreground no-underline outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
                      here && "bg-accent font-medium text-foreground",
                    )}
                  >
                    {labelOf(page)}
                  </a>
                </li>
              );
            })}
          </ul>
        </nav>
      </aside>
      <article className="void-md min-w-0 max-w-3xl flex-1">{children}</article>
    </div>
  );
}
