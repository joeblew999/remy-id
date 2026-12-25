// Auth.js's own routes: the callback from Remy ID (/api/auth/callback/remy-id), the session, and
// its built-in sign-in and sign-out pages.
import { handlers } from "../../../../auth.js";

export const { GET, POST } = handlers;
