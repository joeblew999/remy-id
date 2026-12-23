// Legacy REST route, served from the oRPC contract (src/lib/rest-face-spec.ts, src/app/rest-face.ts).
// Audit log: GET audit.list (?category, ?outcome, ?q, ?limit), POST {action:"prune"} audit.prune.
import { restFace } from "../../app/rest-face";

export const { GET, POST } = restFace("/api/audit");
