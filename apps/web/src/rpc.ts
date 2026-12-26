import { createRemyRpcClient } from "@joeblew999/remy-id-client/rpc";
import type { AppContract } from "../../contract";

export const rpc = createRemyRpcClient<AppContract>();
