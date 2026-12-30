# Current TOKKO environment

Deployment target updated 8 December 2026 PHT. This is the current configuration reference. Older rollout reports describe historical states.

| Setting | Current value |
| --- | --- |
| Maintained local checkout | `C:/Users/Cj Lara/Downloads/tokkodev` |
| Git repository | `princecjqlara/TOKKOdev`, branch `main` |
| Vercel project | `tokkomessenger` |
| Vercel project ID | `prj_zNkWA7KKRkM4tLduyi5GQt6DfiZR` |
| Vercel team | `tokko-messenger` |
| Live origin | `https://tokkomessenger.vercel.app` |
| Supabase project | `ucirfbweulbvjxmvtiox` |

Non-secret identifiers live in `config/deployment.json`. The ignored `.vercel/project.json` must match them. The similarly named `Downloads/sunobot/tokkodev` checkout contains historical code and analysis; its obsolete database variables were removed after an encrypted backup. Do not source deployment settings from it or from Suno/Veo environments.

## Environment files

The maintained ignored `.env.local` is aligned with the production settings in Vercel. Database variables also match Production, Preview and Development scopes. Local-only `NODE_ENV=development` is intentional. Debug logging is disabled.

The private server setting `TOKKO_SHARDS` identifies DB2 for the status panel. The primary routes owner reads and writes over its verified foreign data wrapper. Keep the local operator settings `TOKKO_DB2_SUPABASE_URL`, `TOKKO_DB2_PUBLISHABLE`, `TOKKO_DB2_DATABASE_URL`, `TOKKO_DB2_DATABASE_POOLER_URL_5432` and `TOKKO_DB2_DATABASE_POOLER_URL_6543` out of the hosted app. The Supabase scheduler uses its own Vault configuration.

### Production horizontal owners, 29 December 2026

Production routing is at `20261229_013` on primary and `20261229_008` on DB2. Verify that the release includes the horizontal owner RPCs, capacity monitor, batched audience routing and contact window before deploying.

Primary migration `20261230_003` adds a ten-minute duplicate submission guard. Its service-only RPC is separate from dispatch holds. Never expire a dispatch hold based on age.

The immediate bulk sender in this branch requires the pending primary migration [20261230_005](../database/migration_bulk_recipient_guard.sql). Check the primary application and routing heads against its prerequisites. Verify a current encrypted backup and rehearse the transaction with rollback before applying it. Leave DB2, existing holds, Stops, leases and cooldowns in place. Verify both new service-only RPCs before rolling out matching web, horizontal paced and any dedicated bulk worker builds. Keep horizontal ownership enabled on every sender. Old senders do not acquire these reservations. Observe normal scheduled runs only.

The first authorization reserves the Page and recipient for the campaign. A second immediate campaign with the same rendered sequence for that recipient pauses for review during the ten minutes after accounting. Unconfirmed sends stay protected indefinitely. A blocked group remains queued. Review the original campaign and Messenger before continuing. The change cannot reconstruct earlier deliveries. A rollback to the previous compatible horizontal build leaves the additive schema and evidence intact but loses the new first-send protection. Avoid mixed sender versions while campaigns are active.

Primary migration `20261230_004` adds a read-only check to the campaign timer. It skips a materialized, immediate, specific campaign only when all remaining recipients (1–512) are processing with matching dispatch receipts. The normal scheduler still handles mismatches, other delivery modes and completion. Browser delivery and the claim RPC retain their own guards. Monitor normal timer runs without invoking a sender. Before any further scheduler patch, verify the installed function body and preserve this check. To roll back this migration, verify the installed scheduler fingerprint, restore the previous scheduler definition and grants from the matching backup, then remove only the new helper and its ledger entry in the same transaction.

The primary application migration 20261230_004 and DB2 store migration 20261228_006 have separate [horizontal routing ledgers](horizontal-owners.md). Vercel production requires the private server flag `TOKKO_HORIZONTAL_OWNERS=1`. Build the Supabase functions with `node scripts/build-paced-worker.mjs --horizontal` and `node scripts/build-paced-worker.mjs --horizontal --imports`, then use the output in `.vercel/edge-horizontal`. The scheduled application workers remain on Supabase. Leave the retired DB2 directory and profile ownership schedules off. The legacy builds in `.vercel/edge` are incompatible with horizontal ownership.

Administrator email/hash overrides are unset locally and in production. Both use the enabled protected database configuration through the service-only `tokko_system_admin_credentials` RPC. Missing administrator environment variables do not mean administrator setup is missing.

`.env.example` documents the variables without credentials. It uses a localhost auth origin for a new development setup. The maintained diagnostics environment retains the production origin. For browser development, put a localhost `NEXTAUTH_URL` override in ignored `.env.development.local`; keep the registered Facebook callback in mind when testing OAuth. The checker permits a localhost auth origin and checks the hosted callback independently.

The approved eight-variable database export in `.vercel/database-switch-ucir/vercel-production.env` remains private and matches production. Historical `.vercel` exports and migration backups are evidence, not current configuration sources. Do not bulk-import them.

## Required database variables

- `NEXT_PUBLIC_SUPABASE_URL` and `SUPABASE_URL` must both use `https://ucirfbweulbvjxmvtiox.supabase.co`.
- `NEXT_PUBLIC_SUPABASE_ANON_KEY` and `SUPABASE_ANON_KEY` hold the matching publishable key.
- `SUPABASE_SERVICE_ROLE_KEY` holds the matching backend secret. Never expose it in client code.
- `DATABASE_URL`, `DATABASE_POOLER_URL_5432` and `DATABASE_POOLER_URL_6543` must identify the same project through their host or pooler username.

The server-only URL takes priority in current server clients. Updating only the public URL is insufficient. Public values are compiled into browser JavaScript, so changed hosted environment settings require a redeploy.

Existing OAuth, NVIDIA and webhook settings remain in place. Scheduled GET handlers require authentication. Keep `CRON_SECRET` server-only and aligned with production. See [worker behavior](sync-and-signin-troubleshooting.md).

### Scheduled delivery changes on 14 December 2026

Check the [background storage migrations](background-database-growth.md) for ledger versions `20261214_004` through `20261214_007` first. All four were already installed on TOKKO when their source files were added to this release. Skip installed versions.

Migration `20261214_008` requires ledger entry `20261214_007`. Before deploying handlers, back up the affected functions, grants, ledger and job definitions. Begin a transaction and bind the lowercase SHA-256 hex digest of the production scheduler credential as parameter $1 to `select set_config('tokko.worker_key',$1,true)`. Run the migration body in that same transaction. Compare signatures on a fixed test timestamp without dispatching, check privileges, then roll back and verify the backup matches. Repeat with commit only for a missing migration. The signing key lives in Vault under `tokko_vercel_worker_v1`. Rotate it in coordination with the application credential. Never log headers or the derived key.

Migration `20261214_009` gives campaigns priority over automatic scans and imports during active leases and for the first two minutes after Page cooldown. The same backup and rollback checks apply. To revert, restore the previous application first, then the captured definitions in reverse migration order. Preserve campaign state, grants, job schedules and leases. Never replay historical queue setup scripts on production.

### Campaign gateway requests

Migration `20261214_010` requires `20261214_009` and checks the exact installed claim and receipt definitions. Back up functions, grants, triggers, schedules and the migration ledger. Verify a transactional rollback before applying once. Verify both service-only RPCs in the API schema before deploying the client. Run `node scripts/verify-campaign-gateway.mjs` against the disposable PGlite tooling. Set `TOKKO_TEST_TOOLS` to the tooling package.json if it is outside the current checkout.

The sender checks Stop and claims work in one request. Each checkpoint returns the status alongside its receipt count. Leave the original queue procedures in place. The first activation of an immediate draft with overlapping unsent recipients and identical content on the same active Page returns HTTP 409. The draft stays saved. Review it alongside the active campaign. No existing queues are automatically merged. To roll back, revert the client first, wait for existing workers to exit, then remove only the new trigger and three functions in a transaction with the corresponding ledger entry.

Log ingestion accumulates over the billing cycle. Check gateway request counts and the project-filtered usage chart separately. After the 14 December restart, TOKKO reported `cron.log_statement=off`, `pending_restart=false` and `cron.log_run=on`. No additional restart is needed for this change. Keep cron results, errors and manual Stop checks enabled. See the [post-restart checks](supabase-usage-2026-12-14.md#post-restart-checks).

## Check before using or deploying

```powershell
npm run env:check
npm run env:check:vercel
```

The first checks effective local configuration and the Vercel link. The second also compares production values without printing them, checks all three database scopes, verifies the active deployment, and performs bounded read-only database/administrator checks. A failure names the check or key, never its secret value. Refresh an expired CLI session with `vercel whoami`, then rerun the checker.

Neither command invokes workers, sends messages, updates records or changes billing. Keep environment files, backup keys and raw exports ignored. Commit only templates, checker code and non-secret configuration.

## Database release state

The diagnostics migration `20261117_001` is installed, including `campaigns.failure_counts`, `campaigns.last_error_diagnostic`, `campaign_delivery_failures.diagnostic` and atomic completion metadata. PostgREST schema-cache reads passed. The latest audit found all 20 directly referenced tables, 38 RPC names and 68 checked migration-added columns. The repair passed 28 SQL checks and 129 focused sender/reporting tests, preserving saved campaign states, queues and provider cooldowns.

The operational repair receipts are in `Downloads/sunobot/outputs/tokkosystem-campaign-repair-2026-11-20`. They contain status/counts, not credentials. Meta rate limits remain provider cooldowns; do not clear them or manually replay recipients as a configuration repair.

New and returning inquiry reports use additive migration `20261120_001`. The environment checker includes its event/settings tables and episode view. See [Inquiry Insights](inquiry-insights.md) for the forward-only collection contract, Page scopes and installation checks. No additional credential or chatbot setting is required.

Performance migrations `20261204_001` through `20261204_004` were installed on
4 December 2026 after schema backup and transactional rollback preflight. They
avoid unchanged ingestion writes, back off failed database-originated worker
requests, and remove one redundant message lookup index. All message rows,
campaign states and Page leases were preserved. See [performance architecture](performance.md)
for validation, recovery behavior and the application changes awaiting deployment.

Independent scheduler migration `20261204_006` was installed on 4 December
after rollback verification. All three affected schedules completed their
first subsequent minute tick. The shared hosting recovery rules and the
pending Vercel region change are documented in [performance architecture](performance.md).

Facebook Login uses `https://tokkomessenger.vercel.app/api/auth/callback/facebook`. Messenger webhook subscriptions use `https://tokkomessenger.vercel.app/api/facebook/webhook`. The 4 December origin-switch installer is historical.

## Database and worker release, 5 December 2026

Production migrations `20261205_001` and `20261205_002` reduce full-audience scans and batch saved inquiry writes across up to ten contacts per request. Sliced selections retain their full match count and ordering. Migration `20261204_007` installs leased Messenger history checkpoints. Production sets `MESSAGING_RESUMABLE_SCAN_ENABLED=true`. Check normal scheduled runs after a release. The preceding app works with the additive schema if the worker release is rolled back.
