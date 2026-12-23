// Legacy REST route, served from the oRPC contract (src/lib/rest-face-spec.ts, src/app/rest-face.ts).
// Connected apps: GET account.grants.list, DELETE account.grants.revoke.
import { restFace } from "../../app/rest-face";

export const { GET, DELETE } = restFace("/api/grants");
