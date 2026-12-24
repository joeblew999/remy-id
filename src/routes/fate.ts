// fate's request route (plans/fate-gui.md): reads and writes from the fate client in the browser.
// A transport like /api/rpc, generated from the fate server, which calls the oRPC router in-process
// (src/fate/context.ts): no capability lives here.
import { defineVoidFateRoute } from "void-fate/server";
import { fateStream } from "../fate/live";
import { fateLive, fateServer } from "../fate/server";

export const { GET, POST } = defineVoidFateRoute(fateServer, fateLive, { stream: fateStream });
