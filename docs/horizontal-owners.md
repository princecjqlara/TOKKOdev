# Horizontal contact ownership

## Deployment state

The private routing coordinator and read-only DB2 link were installed on 29 December 2026 PHT. The primary has `horizontal.routing_migrations` through `20261229_002`. DB2 has the routing ledger through `20261229_001` and the separate owner ledger `horizontal.schema_migrations` through `20261229_002`. All 4,096 contact buckets start on primary at epoch 1. The production app still uses the profile split in [sharding.md](sharding.md). The public contact and recipient tables remain physical. Keep `TOKKO_HORIZONTAL_OWNERS` off until the owner write and worker migrations are complete.

### Verify routing before cutover

Run `node --env-file=.env.local scripts/horizontal/install-routing.mjs --check` from the maintained root with the deployed revision. The checker expects the pre-cutover layout. It checks both ledgers and the verified TLS link, compares 13 foreign view definitions by column, reconciles every contact and compares membership keys, statuses, leases and schedules for every recipient. Use this full scan for operator verification only. Normal identity lookups use `horizontal.resolve_owner(page_id,psid)`. The private `horizontal.contact_routes` and `horizontal.recipient_routes` views are for audits. Application roles have no access to either routing schema. The DB2 link role has SELECT access to the 13 views and no command writes.

The explicit `--install` path is for the original unassigned baseline only. It backs up the affected catalog entries and worker definitions under the ignored `.vercel/private-backups` folder, tests reversal, uses a dedicated random credential and verifies the installation after commit. It refuses partial states. A second run on an installed pair only audits. The reverse script `database/horizontal/routing-down.sql` has separate primary and DB2 sections. Only reverse a verified, unused pair, in separate transactions with the primary first. Never apply it after changing assignments or enabling writes. A routing metadata backup alone cannot restore the customer databases.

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
3. On a clone with the routing ledger, verify the existing 4,096 placements and skip `bootstrap.sql` and `coordinator.sql`. Rebind any cloned foreign servers to the isolated peer before allowing connections. On an empty coordinator, install both scripts once and seed 4,096 active primary buckets at epoch 1 with matching ready coordinator rows. A fresh DB2 can use the psql script `install-owner.sql`, which rolls back unless explicitly applied. Never rerun an installed migration.
4. Inventory and detach legacy user triggers on the clone after preserving their definitions. Replace their behaviors before production use. With the legacy writers drained, run `backfill.sql` and call `horizontal.backfill_slots` in separate transactions with the last returned UUID until it returns null. These operations require transaction-local `tokko.horizontal_quiesced` set to `verified`. Check every Page and PSID and all seven dependencies. Run `adopt.sql` inside a rollback transaction first. It requires the same setting and rejects unsettled profiles, active workers and claims. Rehearse installation of `store.sql` and `queue.sql` on the adopted owner. Reconcile existing legacy indexes before adding equivalent indexes.
5. Use `balanceOnce` for bounded steps. It resumes an interrupted move before allocating another. The source becomes inactive, the destination validates all eight tables while hidden, and the source rows are removed only after exact readback. The destination activates with a new epoch. If a step fails, retain both sides and retry using the same intent. Never manually flip an active flag. To reverse a completed move use a new epoch in the opposite direction. The jobs are not scheduled in production.
6. Use `prepareDraft` only for a stopped Page-authorized draft. A failed partial operation may be retried with the same selection and draft ID. Reconcile the entire audience before enabling any gate. For each dispatch, check the central Stop, Page lease, generation and cooldown, then the local gate immediately before sending. An ambiguous provider outcome stays held for reconciliation. Commit receipt accounting before acknowledgement. A lost reply cannot increment the counters twice.

## Compatibility layer on a maintenance clone

The application flag `TOKKO_HORIZONTAL_OWNERS=1` selects the service RPCs for conflict-aware writes. Keep it unset on the live profile split. The RPCs use the current placement for each contact. A stale placement, missing owner or mismatched Page aborts the operation. Existing list reads use service-only views and computed PostgREST relationships. A contact's profile version is null because its profile is on the same owner.

1. Skip the owner upgrade when cloning DB2 at `20261229_002`. For an unassigned baseline at `20261229_001`, back up the private catalog and upsert definition, rehearse `upgradeInactiveOwner()` and `reverseInactiveOwner()` from `scripts/horizontal/owner-upgrade.mjs` in an explicit rollback transaction and compare the restored catalog before applying the upgrade. Never rerun the original installation. Install the same `ownerCommands()` after the primary adoption, store and queue steps.
2. For a preinstalled read link, skip server and login creation. Keep the link read-only until the clone has passed layout and worker checks. A later migration must grant INSERT on the five command views, change the dedicated login's read-only setting, and enable the matching five foreign tables after validating the adopted columns. Retire or rebind the private pre-cutover audit views before adoption because they depend on the original table identities. On a fresh isolated pair, split `link.sql` at the coordinator marker and bind a fresh link secret locally inside each transaction. Keep operator credentials out of the app.
3. On the coordinator install `compat.sql`, `write-coordinator.sql`, `recipient-coordinator.sql` and the coordinator sections of `claims.sql` and `mutations.sql`. Seed all placements before loading `insights-coordinator.sql`. Add `relationships.sql`, `import.sql`, `audience.sql` and `retention.sql` and reload the PostgREST schema cache. The loop completion function accepts both call shapes through its optional message ID. Removing the old overlapping overload fails if dependencies remain.
4. Use the existing batch claim path exclusively. It holds Page and campaign locks, checks Stop and cooldown state and uses one token per batch. It claims the globally first eligible members across both owners. The receipt key includes the campaign, token and recipient. Full and partial retries must match the original payload. A foreign commit and the coordinator commit are separate. Reconcile uncertain outcomes before dispatching more messages.
5. The optional [Supabase maintenance runner](../supabase/functions/horizontal-balance/README.md) starts disabled and needs its own credentials. It only moves existing data during matching, fenced maintenance windows. New contacts route immediately to their assigned buckets. There is no Vercel cron and no automatic provider-level project resume.

## Integration checks

Run the standalone `scripts/horizontal/test-*.mjs` fixtures sequentially to bound memory use. The PGlite tests accept `TOKKO_TEST_TOOLS` pointing to the tool package manifest. The separate `test-fdw.mjs` needs an empty disposable PostgreSQL 17 cluster, listening only on 127.0.0.1 port 55838 with SCRAM and postgres_fdw installed. Supply the path to its temporary postgres password file as the first argument. It creates two temporary databases and isolated roles, and removes them afterward. It uses synthetic contacts only. It exercises migration rollback, private grants, resync, owner edits, a transfer with queued recipients, concurrent claims and receipt replay. A loopback link does not verify hosted TLS, PostgREST embed resolution or Supabase runtime limits.

Append `--volume` after the password file to generate a separate synthetic Page and draft. The volume fixture checks 294,510 unique contacts, 81,370 pending recipients, 368,331 inquiry events, 50,601 tag links and 55,398 failure records. It moves a populated primary bucket, resyncs the moved identities, verifies that the source bucket is empty and repeats the global counts. Its generated data and schema are suitable for routing tests. Actual storage, permissions, latency and restore behavior still require the hosted clone.

## Preflight on 29 December 2026 PHT

The read-only inventory planned 147,255 contacts per owner from a snapshot of 294,510 contacts. The largest bucket contained 102 contacts. The eight source relations occupied 318.03 decimal MB including indexes. A second staged half in the primary would push total usage above its configured 500 MB limit. Deleting tuples alone need not return this storage to the filesystem. Measure reuse and peak space on a clone before choosing the rewrite strategy.

The primary reported 10 enabled application triggers, two dependent views and 11 foreign keys pointing outside the eight relations. The views are contact interactions and inquiry episode facts. The shared parent tables are Pages, campaigns, tags, users and workflow automations. On DB2 these parent rows are absent. Preserve their authorization and deletion semantics at the coordinator. Rehearse the effect of a shared parent disappearing during a write. In particular, a Page delete on a legacy primary can cascade only to local data.

The DB2 upgrade was installed after a rollback rehearsal and a separate reverse migration check. All 107 baseline catalog entries matched after reversal. Postflight confirmed 13 views, zero assignments, zero horizontal contacts and no application access. The existing profile store remained separate.

## Remaining production dependencies

- Restore and reconcile both backups on a full-volume clone. Confirm peak space and lock duration. Inventory legacy foreign keys, indexes, grants, trigger effects and views bound to the old table OIDs, including Page and campaign deletion. Rebind or replace them on the clone before cutover.
- Verify hosted service permissions and filters through PostgREST. Benchmark the row-by-row guarded mutations and retention at production volume. Exercise distributed commit interruption and reconcile claims with dispatch disabled. The existing claim RPC validates a live Page lease but does not receive a worker identity.
- Verify the Edge Function bundle, private connectivity, Vault setup and actual host limits. Arrange a coordinated write pause for the initial transfer, complete the readback and rollback checks and verify restored scheduled workers without sending a test campaign.
