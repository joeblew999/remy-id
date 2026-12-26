// Admin oRPC routers, spread into the root router in src/app/router.ts.
import { auditRouter } from "./audit";
import { clientsRouter } from "./clients";
import { keysRouter } from "./keys";
import { usersRouter } from "./users";

export const adminRouter = {
  clients: clientsRouter,
  users: usersRouter,
  audit: auditRouter,
  keys: keysRouter,
};
