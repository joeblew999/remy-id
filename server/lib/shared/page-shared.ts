// What a page's loader hands the root layout as Void's shared data (guide/pages-routing/layouts.md
// "Shared Data"): who is looking, so the header's links are right in the first HTML. A page reads
// its own viewer from its props; a page without a loader leaves this out and the layout asks
// `account.me` itself. Types only: pages and the layout import it, loaders fill it in
// (src/app/page-rpc.ts).
import type { AccountMe } from "../../contract/account";

export interface PageShared {
  viewer?: Pick<AccountMe, "signedIn" | "isAdmin">;
}

declare module "void" {
  interface CloudContextVariables {
    shared?: PageShared;
  }
}
