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

The maintained ignored `.env.local` is aligned with the 19 production settings in Vercel. Database variables also match Production, Preview and Development scopes. Local-only `NODE_ENV=development` is intentional. The new project uses the maintained production credentials. Debug logging is disabled.

Administrator email/hash overrides are unset locally and in production. Both use the enabled protected database configuration through the service-only `tokko_system_admin_credentials` RPC. Missing administrator environment variables do not mean administrator setup is missing.

`.env.example` documents the variables without credentials. It uses a localhost auth origin for a new development setup. The maintained diagnostics environment retains the production origin. For browser development, put a localhost `NEXTAUTH_URL` override in ignored `.env.development.local`; keep the registered Facebook callback in mind when testing OAuth. The checker permits a localhost auth origin and checks the hosted callback independently.

The approved eight-variable database export in `.vercel/database-switch-ucir/vercel-production.env` remains private and matches production. Historical `.vercel` exports and migration backups are evidence, not current configuration sources. Do not bulk-import them.

## Required database variables

- `NEXT_PUBLIC_SUPABASE_URL` and `SUPABASE_URL` must both use `https://ucirfbweulbvjxmvtiox.supabase.co`.
- `NEXT_PUBLIC_SUPABASE_ANON_KEY` and `SUPABASE_ANON_KEY` hold the matching publishable key.
- `SUPABASE_SERVICE_ROLE_KEY` holds the matching backend secret. Never expose it in client code.
- `DATABASE_URL`, `DATABASE_POOLER_URL_5432` and `DATABASE_POOLER_URL_6543` must identify the same project through their host or pooler username.

The server-only URL takes priority in current server clients. Updating only the public URL is insufficient. Public values are compiled into browser JavaScript, so changed hosted environment settings require a redeploy.

Existing OAuth, NVIDIA and webhook settings remain in place. Worker routes in the current application are intentionally public; the retained `CRON_SECRET` is not an authentication requirement for these workers. See [worker behavior](sync-and-signin-troubleshooting.md).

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

## Event retention and platform limits (December 2026)

Migration `20261208_002` bounds the two unbounded event stores inside the
existing hourly maintenance job. `outbound_message_events` drains rows older
than 30 days (attribution only needs recent exports); `tokko_inquiry_events`
drains rows older than 90 days while keeping every event that still anchors an
open insight episode. Both run in bounded batches from
`app_private.run_database_maintenance` and are tunable through
`database_maintenance_config` columns without a redeploy.

Platform ceilings observed on the free tier:
- Supabase: 500 MB database, ~60 connections. Health snapshots already mark
  `critical` past 490 MB, but nothing consumed that status before; the
  retention drains are what move size back under it. Row deletion frees space
  inside the existing files; a `VACUUM (FULL)` on the two drained tables is a
  manual, one-off compaction if the quota still reads high after a week.
- Vercel Hobby: 10-second default function timeout (300 s per function here
  via `vercel.json`, which requires Pro for cron paths — flag if a downgrade
  is ever requested), one region, and Fluid Compute logging per-invocation
  CPU. The polling reductions and single stats endpoint are what keep
  invocations low enough for Hobby traffic.

Migration 20261208_003 removed the per-send audit row for bulk campaign
sends. Campaign attribution now rides on the recipient receipt
(campaign_recipients.message_id); manual, automation and welcome sends
still write outbound_message_events rows at conversation volume. The
drained audit store compacts to kilobytes, and the daily write volume drops
from roughly 40 MB to a few MB.
