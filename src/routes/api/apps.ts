// Legacy REST route, served from the oRPC contract (src/lib/rest-face-spec.ts, src/app/rest-face.ts).
// Remy apps to launch: account.apps (signed in).
import { restFace } from "../../app/rest-face";

export const { GET } = restFace("/api/apps");
