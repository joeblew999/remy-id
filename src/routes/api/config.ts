// Legacy REST route, served from the oRPC contract (src/lib/rest-face-spec.ts, src/app/rest-face.ts).
// Public sign-in config: public.config.
import { restFace } from "../../app/rest-face";

export const { GET } = restFace("/api/config");
