// Legacy REST route, served from the oRPC contract (src/lib/rest-face-spec.ts, src/app/rest-face.ts).
// OAuth clients: GET clients.list, POST clients.register (also the legacy HMAC), PATCH clients.update.
import { restFace } from "../../app/rest-face";

export const { GET, POST, PATCH } = restFace("/api/clients");
