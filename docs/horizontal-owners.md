# Horizontal contact ownership

## Deployment state

DB2 has an empty private schema at `horizontal.schema_migrations` version `20261229_001`. Its application roles have no schema access. It has zero bucket assignments and no active campaign gates. The production app still uses the profile split in [sharding.md](sharding.md). The owner modules in this branch are not connected to the production routes or scheduler.

Do not apply `adopt.sql` to a running installation. It moves the existing relations out of their original schemas, which would interrupt the current dashboard, webhook, imports and queue workers. Deploying the code files alone does not switch data owners.

## Model

The coordinator stores 4,096 routing entries and campaign accounting metadata. The first 12 bits of MD5 over the lowercase Page UUID, a colon and the exact PSID select a bucket. This is a partition key only. The unique Page and PSID constraint on the owner distinguishes contacts even if they share a bucket. A single owner and epoch fence writes. Store availability never changes placement.

Each owner stores the complete contact, tags, workflow states, outbound events, inquiry events, draft or active recipients, hourly interaction statistics and delivery failures. The old Page-level packed message attribution blocks have no recoverable original contact IDs. They remain shared history. The application must still validate Page membership, tag visibility, campaigns, users and automation ownership before calling the private stores.

The list and bulk lookup adapters use request-scoped PostgreSQL connections. The coordinator and the primary owner need separate dedicated sessions even when they share a database. A layout change or incomplete result fails the request. The current implementation rejects reads while any bucket is moving. This is a maintenance-mode implementation. It needs narrower read fencing before online rebalancing.

## Verification

Use Node 22 and the existing PGlite fixture installed under `outputs/campaign-scale-tools`. The first three commands use synthetic fixtures. The fourth opens read-only repeatable-read transactions on the maintained Supabase projects and loads one complete bucket into an in-memory database. No row values are logged.

```powershell
npm run test:release -- src/lib/__tests__/horizontal.test.ts
node scripts/horizontal/test-move.mjs
node scripts/horizontal/test-queue.mjs
node --env-file=.env.local scripts/horizontal/rehearse.mjs
```

The optional `--db2-rollback` check requires an empty unassigned owner. It stages the same bucket with the active flag off, verifies the complete canonical JSON, checks reader invisibility and rolls back. The test fails if any contact, campaign gate or assignment is present afterwards. The primary remains read-only.

The size projection uses half the allocated bytes of all eight relations including indexes. It is a planning estimate. The observed primary would exceed 500 decimal MB with a second staged half. In-place adoption avoids a second full copy but still requires headroom for tuple changes, indexes and maintenance. The fixture verifies table file identities across adoption. A production-sized clone is still needed to measure peak disk and locking.

## Conversion sequence for a maintenance clone

1. Back up both complete databases, including jobs, triggers, functions, grants, leases, the eight relations and dependent objects. Restore to a separate environment with network dispatch disabled. The older profile backup covers only a subset. Keep original database pairs together.
2. Drain the legacy profile mover through its restore path and reconcile all pending edits and retired versions. Disable the old directory, profile job and all writers on the clone, including webhooks. Confirm no active claims or unprocessed imported leases. Keep manual Stops, cooldowns, draft membership and scheduling unchanged.
3. Install `bootstrap.sql` and `coordinator.sql` from `database/horizontal` on the coordinator. Install the owner bootstrap on the primary only once if it is also the coordinator. Start with all 4,096 buckets active on primary at epoch 1, with matching ready coordinator rows. A fresh DB2 can use the psql script `install-owner.sql`, which rolls back unless explicitly applied. Never rerun an installed migration.
4. Inventory and detach legacy user triggers on the clone after preserving their definitions. Replace their behaviors before production use. With the legacy writers drained, run `backfill.sql` and call `horizontal.backfill_slots` in separate transactions with the last returned UUID until it returns null. These operations require transaction-local `tokko.horizontal_quiesced` set to `verified`. Check every Page and PSID and all seven dependencies. Run `adopt.sql` inside a rollback transaction first. It requires the same setting and rejects unsettled profiles, active workers and claims. Rehearse installation of `store.sql` and `queue.sql` on the adopted owner. Reconcile existing legacy indexes before adding equivalent indexes.
5. Use `balanceOnce` for bounded steps. It resumes an interrupted move before allocating another. The source becomes inactive, the destination validates all eight tables while hidden, and the source rows are removed only after exact readback. The destination activates with a new epoch. If a step fails, retain both sides and retry using the same intent. Never manually flip an active flag. To reverse a completed move use a new epoch in the opposite direction. The jobs are not scheduled in production.
6. Use `prepareDraft` only for a stopped Page-authorized draft. A failed partial operation may be retried with the same selection and draft ID. Reconcile the entire audience before enabling any gate. For each dispatch, check the central Stop, Page lease, generation and cooldown, then the local gate immediately before sending. An ambiguous provider outcome stays held for reconciliation. Commit receipt accounting before acknowledgement. A lost reply cannot increment the counters twice.

## Remaining production dependencies

- Replace direct PostgREST queries and embeds in contact search, sync, webhook, tag and workflow paths. Register private owner connections with least privilege. Preserve last inbound timestamps, tag access, inquiry collection and Page deletion semantics.
- Adapt the SQL import, filtered selection, dynamic audience, receipt, retention and claim functions. The current claim code uses physical row locks. A union view cannot replace those locks. Integrate manual Stop propagation, central leases and counters with owner-local dispatch gates. Test concurrent claims and worker failure with multiple PostgreSQL sessions and no real provider calls.
- Implement the Supabase-hosted maintenance runner and crash recovery for the new layout. Keep it independent of Vercel. Complete full-volume rehearsal and restore checks before arranging a coordinated write pause and switching readers.
