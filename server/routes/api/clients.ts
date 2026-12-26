// The one legacy REST route, served from the oRPC contract (src/lib/rest-face-spec.ts,
// src/app/rest-face.ts): POST clients.register, also with the legacy HMAC other apps' scripts send.
import { restFace } from "../../app/rest-face";

export const { POST } = restFace("/api/clients");
