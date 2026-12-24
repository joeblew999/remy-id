// fate's live route (plans/fate-gui.md): the server-sent events stream and its subscribe/unsubscribe
// control requests, handled by Void's live stream (src/fate/live.ts).
import { defineVoidFateLiveRoute } from "void-fate/server";
import { fateStream } from "../fate/live";

export const { GET, POST } = defineVoidFateLiveRoute(fateStream);
