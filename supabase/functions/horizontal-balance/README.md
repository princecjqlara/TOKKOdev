# Supabase maintenance balance

Supabase schedules this Edge Function once a minute during an enabled
maintenance window. Each signed invocation uses dedicated TLS connections
to the maintained primary and DB2. It checks all 4,096 buckets once, then
moves up to 32 buckets sequentially. It starts a new move only if the time,
capacity and payload checks still pass. A failed move leaves one durable
intent. The next invocation recovers that intent before considering a new
batch. Replies contain status text only.

The planner gives 2,048 buckets to each owner, including empty buckets.
This distributes future inserts even on a sparse installation. The same
Page and PSID always select the same bucket. Pairing adjacent populations
reduces contact imbalance, then pending-recipient imbalance. Counts may
differ because buckets move as a unit. When both owners have half the
buckets and the remaining count differences fit one bucket each, automatic
planning holds the layout steady. For an audited placement set
`horizontal.balance_window.db2_buckets` on the coordinator to the approved
array of exactly 2,048 distinct bucket numbers between 0 and 4,095. Recheck
its aggregate counts before opening the window. Clear it alongside the
window settings. Only bucket numbers enter the plan.

## Installation on an isolated rehearsal pair

1. Install the owner and coordinator migrations, including the queue guard.
   Apply the first section of `database/horizontal/schedule.sql` on each owner
   and the coordinator section only on the primary, in reviewed transactions.
   The scheduler requires Vault, pg_cron, pg_net and pgcrypto in `extensions`.
   The login and cron job are disabled at installation. The policy migration
   takes table locks. Rehearse it on the clone and install during the write
   pause. It preserves existing policies and enables row security on the
   eight private contact tables, queue metadata and placements. It rejects
   forced row security and additional restrictive policies that could hide
   records from the runner. Review any conflicts before proceeding.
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
   traffic. Keep the pause in place through reconciliation. Preserve all
   Stops and cooldowns. If local campaign gates exist, the gate records
   governing recipients being moved must match on both owners. Save backups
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
   Extend the same window UUID on both owners to resume an interrupted
   transfer. The coordinator blocks clearing or replacing an interrupted
   window. Do not change targets while work is unfinished.
   Disable the login, Edge switch and schedule before resuming writers.

## Maintenance access

The dedicated login has no row security bypass. Its permissive and
restrictive policies both check the actual session identity, the approved
window ID, expiration time and the session's shared advisory lock. Inherited
permissive policies cannot grant access outside that window. An expired
authorization raises a database error so the transfer cannot mistake hidden
data for an empty bucket. The runner checks the policy definitions and
active row security on both owners before using an inventory. Keep the
login free of role memberships and retain the existing table owners for
the application's private functions. A dispatch hold, unacknowledged
receipt, or outstanding worker lease prevents new transfers.

## Limits

This is a maintenance procedure. The current compatibility views reject
traffic during transfers. The window is an operator assertion that external
workers are paused, and does not itself stop all callers. The runner does
not provision projects, authorize delivery, recalculate campaign counters
or start a sender. The 50-second invocation budget reserves at least 12
seconds before starting a bucket. A single snapshot may be up to 4 MiB.
The total estimated source payload per invocation is capped at 8 MiB.
The runner reserves 16 MiB below a 400 MB destination ceiling. These are
upper limits. Cross-region latency may allow far fewer buckets per run.
Validate actual throughput, peak space and recovery on a full-volume clone.
The local schedule test uses synthetic pg_net and cron functions, two
owner schemas and transaction savepoints. It cannot establish hosted
connectivity or execution time. Run `node scripts/horizontal/test-schedule.mjs`
and `node scripts/horizontal/test-move.mjs` for offline regression checks.
