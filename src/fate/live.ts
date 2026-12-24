// The live stream behind the fate GUI prototype (plans/fate-gui.md): Void's `void/live` carries
// "AdminUser <id> changed" events; each subscriber then reads the row again through the fate server
// with its own session, so the router's scopes decide what it sees. Subscriptions run the fate
// server's `live.authorize` policy (staff who may read the row), and anonymous connections are
// refused (no `allowAnonymousControl`).
import { createVoidFateSubscriptionHandler } from "void-fate/server";
import { defineLiveStream } from "void/live";
import { fateServer } from "./server";

export const fateStream = defineLiveStream({
  id: "fate",
  onSubscribe: createVoidFateSubscriptionHandler(fateServer),
});
