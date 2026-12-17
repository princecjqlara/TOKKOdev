# Dedicated campaign sender

This optional Node service runs the existing campaign sender on an always-on server. The application uses it only when both worker settings are configured. Removing the settings leaves the original Vercel and paced Supabase paths available.

## Placement and safeguards

TOKKO keeps one authoritative campaign queue in Supabase project `ucirfbweulbvjxmvtiox`. Keep DB2 in its configured data-store role. Never duplicate campaign cron jobs, recipients, receipts, cooldowns or Page leases on another database.

The service accepts immediate, materialized, single-part campaigns with at least 1,000 original recipients and fewer than three Page rate strikes. The threshold uses the original audience so the last few recipients can finish on the same worker. AI, recurring, best-time, scheduled and loop campaigns retain their existing paths. Requests with transient media overrides, custom batch limits or added delays stay on the original path. A Page with three or more strikes can still qualify for paced recovery.

Each worker handles at most four tasks at a time. Each task re-reads the signed revision and uses the original sender's 210-second budget, adaptive Page concurrency, provider feedback, Stop checks, claim tokens and receipt checkpoints. It requests continuation through the primary scheduler. The service has no polling loop and no independent task store.

## Deployment

1. Use a trusted always-on host with Node 22, a local HTTPS reverse proxy, and network access to the TOKKO primary and Facebook. Run the same Git revision as the app. Install with `npm ci` and build with `npm run worker:build`. Keep the generated `.vercel/bulk-worker.mjs` and installed packages together. The process listens only on `127.0.0.1`, port `8787` by default. Set `PORT` to change it.
2. Use the host's private secret manager. Give the worker only the primary `SUPABASE_URL`, the primary `SUPABASE_SERVICE_ROLE_KEY`, `TOKKO_BULK_WORKER_URL` and `TOKKO_BULK_WORKER_SECRET`. The URL must be the canonical public HTTPS origin followed by `/v1/bulk`, without a trailing slash or query. Generate a fresh random 32-byte secret encoded in hexadecimal for signing. Use a separate value from all existing secrets. Keep the local application environment and admin, DB2, OAuth and database login credentials off the worker host.
3. Run `npm run worker:check`. It reads zero campaign rows and exits without opening a listener. Run `npm run worker:start` under a process supervisor with automatic restart and at least five minutes of graceful shutdown time. Proxy only GET and POST on `/v1/bulk`. Preserve the four `x-bulk-*` headers and the response receipt. Disable caching, redirects, request retries and header logging.
4. An unsigned GET must return 401. Run `npm run worker:probe` for a signed GET that checks readiness without dispatching a campaign. Run the environment checks in [environment.md](environment.md) before changing Vercel. Set only the two worker-specific settings in Vercel Production after the service is ready. Redeploy the application. Keep these settings out of Preview and Development.
5. Observe normal scheduled runs. Never issue a test delivery. Check elapsed time, CPU seconds per 1,000 attempted recipients, unique receipts, stale claims and provider cooldowns. Compare campaigns with similar Page pacing and content. A simulated concurrency test cannot predict Facebook throughput.

## Recovery

The readiness probe and handoff share a three-second deadline. A failed probe or signed busy response keeps delivery local. A lost POST acknowledgement leaves the saved campaign with the scheduler for reconciliation. If the worker dies after a claim, existing expiration and recovery rules apply. As with local sends, a provider acceptance followed by a crash before the receipt write can leave an uncertain delivery.

To roll back, remove both worker-specific settings from Vercel and redeploy. Drain the service with SIGTERM or SIGINT. Let active tasks save their receipts and release their leases. No SQL migration, recipient replay or queue reset is required.
