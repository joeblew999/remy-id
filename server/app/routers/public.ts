// oRPC `public.*` (src/contract/public.ts): anonymous, so every caller gets the same answer.
import { readPublicConfig } from "../../lib/setup/public-config";
import { os } from "../rpc";

export const publicRouter = {
  config: os.public.config.handler(({ context }) => readPublicConfig(context.env)),
};
