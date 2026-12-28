# Supabase maintenance balance

This Edge Function performs at most one bucket transfer per signed invocation.
It uses dedicated, certificate-verified PostgreSQL sessions to the maintained
primary and DB2. The manifest and the owner inventories must agree on all
4,096 buckets. An interrupted transfer takes priority over a fresh move.
Only the SQL job can issue a valid single-use challenge. All replies are
short status messages, without contact data or connection details.

## Installation on an isolated rehearsal pair

1. Install the owner and coordinator migrations, including the queue guard.
   Apply the first section of `database/horizontal/schedule.sql` on each owner
   and the coordinator section only on the primary, in reviewed transactions.
   The scheduler requires Vault, pg_cron, pg_net and pgcrypto in `extensions`.
   The login and cron job are disabled at installation. Verify grants and any
   inherited row security before enabling the login. The runner rejects
   sessions where row policies could hide owner rows.
2. Bundle `index.ts` with the parent repository's `scripts/horizontal/move.mjs`
   and `placement.mjs`. The Edge runtime must support the pinned npm pg driver,
   TLS access to both direct database hosts and Node crypto. The endpoint uses
   a custom HMAC check instead of Supabase JWT verification. Configure only
   this function with `verify_jwt=false` and verify invalid requests return
   401 before enabling any schedule.
3. Store a fresh 32-byte random key encoded as lowercase hex under Vault name
   `tokko_horizontal_balance_v1` and Edge secret `TOKKO_BALANCE_KEY`. Store the
   trusted PEM chain in `TOKKO_BALANCE_CA`. Provision independent protected
   credentials of at least 32 characters for each `tokko_horizontal_balance`
   role, under `TOKKO_BALANCE_PRIMARY_PASSWORD` and `TOKKO_BALANCE_DB2_PASSWORD`.
   Never put these settings on Vercel. Use deployments with isolated secret
   access and rotate credentials on completion. Keep login and Edge access
   disabled outside approved maintenance.
4. Drain writers and workers and verify all transactions, claims, receipts
   and live gates have settled. Pause the legacy schedules and inbound
   traffic. Keep the pause in place through reconciliation. Save backups
   and verify both restore paths. Set the same fresh UUID in the single
   `horizontal.balance_window.window_id` row on both owners and a UTC
   `run_until` timestamp between 90 seconds and one hour ahead. Enabling the
   window fences application writes on the eight relations. Only after both
   windows agree enable maintenance login, `TOKKO_BALANCE_ENABLED=1` and the
   inactive `tokko-horizontal-balance` cron job. Observe scheduled runs.
5. Stop the job and wait for active sessions to exit. If any placement is
   unfinished, leave both writer fences in place and restore the same pair
   for a scheduled retry. Never manually change a bucket flag. Reconcile all
   placements and contact dependencies before clearing both window fields
   on both owners. Expiry stops new work while retaining the writer fences.
   Disable the login, Edge switch and schedule before resuming writers.

## Limits

This is a maintenance procedure. The current compatibility views reject
traffic during transfers. The window is an operator assertion that external
workers are paused, and does not itself stop all callers. The runner does
not provision projects, authorize delivery, recalculate campaign counters
or start a sender. It estimates capacity conservatively, holds oversized
snapshots above 4 MiB, and reserves four times that size below a 400 MB
database ceiling. Validate actual disk headroom and recovery on a
full-volume clone. The local schedule test uses synthetic pg_net and cron
functions and a simulated second inventory. It cannot establish hosted
connectivity or execution time. Run `node scripts/horizontal/test-schedule.mjs`
and `node scripts/horizontal/test-move.mjs` for offline regression checks.
