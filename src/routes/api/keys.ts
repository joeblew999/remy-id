// Legacy REST route, served from the oRPC contract (src/lib/rest-face-spec.ts, src/app/rest-face.ts).
// Signing keys: GET keys.list, POST {action:"retire"|"prune"} keys.retire / keys.prune.
import { restFace } from "../../app/rest-face";

export const { GET, POST } = restFace("/api/keys");
