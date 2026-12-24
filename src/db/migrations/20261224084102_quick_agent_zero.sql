-- void:allow-destructive
-- remy-id:allow-rebuild the last step of expand/contract: Better Auth's limiter has been off since the
-- deploy before this one (Cloudflare limiters count instead), so nothing reads or writes rateLimit and its rows
-- were short-lived per-IP counters. Nothing references it.
DROP TABLE `rateLimit`;
--> statement-breakpoint
