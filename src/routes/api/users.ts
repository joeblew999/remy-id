// Legacy REST route, served from the oRPC contract (src/lib/rest-face-spec.ts, src/app/rest-face.ts).
// Users: GET users.list (?q, ?limit), POST {action:"revoke_sessions"} users.revokeSessions.
import { restFace } from "../../app/rest-face";

export const { GET, POST } = restFace("/api/users");
