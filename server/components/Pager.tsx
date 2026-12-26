// Back and Next under a paged admin list (src/contract/paging.ts). The page's URL holds its place
// (src/lib/paging.ts): `?cursor=` is this page (none: the first) and `?back=` the pages before it,
// so a reload, a shared link and the browser's Back all land on the same page. Next is prefetched
// as it comes into view or under the pointer, so it opens at once.
import { Link } from "@void/react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { Href } from "void/routes";
import { cn } from "../lib/shared/utils";
import { buttonVariants } from "./ui/button";

export function Pager({
  backHref,
  nextHref,
  label,
}: {
  /** The previous page (null on the first page). */
  backHref: Href | null;
  /** The next page (null on the last page). */
  nextHref: Href | null;
  /** What the pages are of, for screen readers ("Users pages"). */
  label: string;
}) {
  if (!backHref && !nextHref) {
    return null;
  }
  const link = cn(buttonVariants({ variant: "outline", size: "sm" }));
  return (
    <nav aria-label={label} className="flex items-center justify-end gap-2">
      {backHref ? (
        <Link href={backHref} className={link}>
          <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
          Previous
        </Link>
      ) : null}
      {nextHref ? (
        <Link href={nextHref} prefetch={["visible", "hover"]} className={link}>
          Next
          <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
        </Link>
      ) : null}
    </nav>
  );
}
