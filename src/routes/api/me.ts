// Legacy REST route, served from the oRPC contract (src/lib/rest-face-spec.ts, src/app/rest-face.ts).
// Who is calling: account.me.
import { restFace } from "../../app/rest-face";

export const { GET } = restFace("/api/me");
