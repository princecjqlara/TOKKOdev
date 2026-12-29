# Horizontal contact ownership

## Deployment state

### Bulk preparation and contact lists, 29 December 2026

The current routing versions are primary `20261229_013` and DB2 `20261229_008`. The application and store versions remain `20261228_005` and `20261228_006`. Keep the horizontal release active. The owner handler accepts up to 20,000 recipients per internal enqueue. Explicit application requests use batches of 5,000 and validate up to 10,000 selected IDs per Page. Claim and receipt limits are unchanged. The selection snapshot carries the owner and epoch into the queue transaction. Both the coordinator and the physical owner verify the placement.

The new list RPC reads bounded, ordered prefixes for unfiltered Pages. Filtered queries use independent tag ID sets. Page membership and tag visibility are still checked in the application. A failed or incomplete result must not activate a draft. Reconcile any ambiguous campaign response before retrying. The application backs off automatically after failed Messenger scans. Two older blocked Facebook imports need Page reconnection by their owners.

The migration scripts are `scripts/horizontal/install-batched.mjs` and `scripts/horizontal/install-contact-window.mjs`. Both require the verified encrypted backup pair. The first also requires an isolated restore with both the full and explicit-selection rehearsals verified. Never replay an earlier queue migration or roll back to a build without horizontal routing. The older sections below describe the rollout history.

The coordinated production cutover on 29 December 2026 PHT installed routing migration `20261229_004` on the primary and `20261229_003` on DB2. The subsequent Page count migration advanced those ledgers to `20261229_005` and `20261229_004` respectively. DB2's owner schema remains at `20261229_002`. Each owner holds 2,048 buckets. Public contacts and recipients are now combined views. Use `TOKKO_HORIZONTAL_OWNERS=1` on the web app and build all four paced workers and the import worker with `--horizontal`. The legacy directory and profile jobs must remain disabled. Do not reinstall the old queue functions or revert to legacy workers on this schema.

Run `node --env-file=.env.local scripts/shards.mjs check` for storage or `node --env-file=.env.local scripts/shards.mjs profile-status` for an aggregate identity and queue audit. The latter reads both stores. New inserts route automatically with no Vercel cron. The separately deployed horizontal-balance function is disabled. Supabase pg_cron now runs the online mover directly. Keep the separate maintenance runner off.

Primary routing migration `20261229_006` in `tag-activity.sql` updates the auto-tag scheduler and Page claim lookup. Each owner aggregates the most recent inbound timestamp per Page up to the same cutoff. The existing job keeps its cooldown, lease, quota and scheduling checks. Validate subsequent normal cron runs through `cron.job_run_details`. Never rerun the initial owner conversion against the live pair.

### Four-hour capacity checks

Primary routing migration `20261229_008` adds ready bucket counts, transfer status and the actual scheduler state to the service-only capacity report. It also limits hourly terminal recipient and failure cleanup to 128 rows per batch to bound the cost of routed deletes. Retention periods are unchanged. Check both the cron result and the latest `app_private.database_maintenance_runs.status` after the next scheduled run.

Primary routing migration `20261229_009` in `inquiry-maintenance.sql` reduces the terminal batch to 16. Inquiry cleanup skips scans of episode history when there are no expired records. Each owner checks for potential orphan events before the combined view verifies deletion candidates. Both inquiry functions cap their own batches at 128 and match Page, contact and event ID. Monitor the backlog of expired records as well as the hourly runtime.

The enabled online mover uses primary routing version `20261229_010` and DB2 version `20261229_006`. The web release alone does not install or enable it. The operator audit reports `automatic_moves` only when both the controller and its scheduled command are enabled. A null value means the capacity report lacks this information.

Routing ledgers `20261229_007` on primary and `20261229_005` on DB2 install `capacity.sql`. The primary Supabase job `tokko-owner-capacity` runs at minute 22 of every fourth hour UTC. It reads one size from each database using the private TLS link. There is no Vercel schedule. The latest result replaces the previous row in `horizontal.capacity`.

If either database reaches 350,000,000 bytes or the remote reading fails, the primary sends a signed GET to `/api/cron/shard-capacity`. The handler records whether the operator should check connectivity, review placement, wait for active work or expand capacity. Open **Admin → Database capacity** to see the reading and recommendation. No customer records, credentials or sizes are sent in the request. Acknowledged alerts stay quiet until the condition changes. An unacknowledged alert retries on the next scheduled check. A healthy reading clears it. The signed alert endpoint cannot move contacts. The database procedure separately evaluates whether to move one bucket.

Apply the DB2 section before the coordinator section after verifying both backups and rehearsing the SQL in rollback transactions. The schedule starts inactive. Enable it with `cron.alter_job` after the signed endpoint is deployed and verified. Disable only that job to stop future capacity checks. Never disable the delivery or import workers for this monitor.

### Current operating procedure

Routing ledgers 20261229_006 and 007 on DB2 precede 20261229_010 and 011 on primary. The application and store ledgers remain unchanged. The legacy instructions below describe the earlier cutover only. Never rerun adoption, split, queue setup, profile migration or legacy worker installation on this pair.

The single existing job runs `CALL horizontal.online_tick()` at 00:22, 04:22, 08:22, 12:22, 16:22 and 20:22 UTC. It commits the capacity reading before sampling, planning or recovery. Monitor the last cron status, sample timestamp, coordinator pending flag and published history separately. The backup field records a manually verified recovery point. Refresh it only after restoring and reconciling a new encrypted pair. The scheduled task never creates Windows backups.

A move requires a source at least 350 MB, a gap greater than 50 MB and a destination below 350 MB after four times the estimated bytes and again after four times the serialized payload, plus 8 MB. Both databases above threshold call for expansion. The job requires a smaller live tuple imbalance and an improved joint score. Limits are 128 contacts, 2,048 rows, 1 MB of estimated tuples and 2 MB of canonical JSON. A 24-hour bucket cooldown, busy checks and a 12-hour pause after a slow publication limit churn. The 12-second elapsed check rejects late publications before commit. The session statement timeout still bounds a blocked remote call. Inspect the 30-day samples before increasing throughput. A single bucket per tick can move at most 768 contacts per day. The 500 MB budgets are decimal.

The coordinator commits a ticket before publication. Only its placement and epoch select the visible copy. The peer journal retains the old DB2 source or an unconfirmed new DB2 copy. Pending work takes priority over planning. Reconciliation checks the peer revision and layout and waits for older readers before DB2 retirement. If reconciliation fails, investigate connectivity and journal consistency. Leave the ticket and both copies intact. Do not clear holds, override an epoch or replay a delivery.

To pause new moves, run `UPDATE horizontal.online_control SET enabled=false WHERE singleton` on the verified primary. Keep the capacity job active so pending reconciliation continues. Verify the pending flag clears, the peer journal has no ticket and the operator audit agrees with the physical owners. Roll back the web alias only to a compatible horizontal build. Leave the SQL fences installed. A reverse move needs a new ticket and epoch. Restore both projects to an isolated environment for catastrophic recovery and reconcile all later writes, receipts and external provider outcomes before any production switchover.

Hourly terminal cleanup processes at most 256 rows across both owners under locked terminal campaigns. Check both cron history and the internal maintenance result for the matching interval. A timed-out transaction can leave no internal row. Retention intervals have not changed.

### Historical pre-cutover checks

Run `node --env-file=.env.local scripts/horizontal/install-routing.mjs --check` from the maintained root with the deployed revision. The checker expects the pre-cutover layout. It checks both ledgers and the verified TLS link, compares 13 foreign view definitions by column, reconciles every contact and compares membership keys, statuses, leases and schedules for every recipient. Use this full scan for operator verification only. Normal identity lookups use `horizontal.resolve_owner(page_id,psid)`. The private `horizontal.contact_routes` and `horizontal.recipient_routes` views are for audits. Application roles have no access to either routing schema. The DB2 link role has SELECT on 13 views and INSERT only on the five command views. Physical tables remain private. DB2 rejects writes to unassigned buckets.

The separate `--enable-writes` step upgrades only the original read-only pair. It backs up the ACLs and mapping options, rehearses both reverse migrations, tests synthetic writes in a rollback transaction, verifies remote rollback and confirms that unassigned writes fail. A guarded reverse script in `disable-writes.sql` returns an unused pair to read-only before reversing the initial setup.

The explicit `--install` path is for the original unassigned baseline only. It backs up the affected catalog entries and worker definitions under the ignored `.vercel/private-backups` folder, tests reversal, uses a dedicated random credential and verifies the installation after commit. It refuses partial states. A second run on an installed pair only audits. The reverse script `database/horizontal/routing-down.sql` has separate primary and DB2 sections. Only reverse a verified, unused pair, in separate transactions with the primary first. Never apply it after changing assignments or enabling writes. A routing metadata backup alone cannot restore the customer databases.

Do not apply `adopt.sql` to a running installation. It moves the existing relations out of their original schemas, which would interrupt the current dashboard, webhook, imports and queue workers. Deploying the code files alone does not switch data owners.

## Original cutover model

The coordinator stores 4,096 routing entries and campaign accounting metadata. The first 12 bits of MD5 over the lowercase Page UUID, a colon and the exact PSID select a bucket. This is a partition key only. The unique Page and PSID constraint on the owner distinguishes contacts even if they share a bucket. A single owner and epoch fence writes. Store availability never changes placement.

Each owner stores the complete contact, tags, workflow states, outbound events, inquiry events, draft or active recipients, hourly interaction statistics and delivery failures. The old Page-level packed message attribution blocks have no recoverable original contact IDs. They remain shared history. The application must still validate Page membership, tag visibility, campaigns, users and automation ownership before calling the private stores.

The list and bulk lookup adapters use request-scoped PostgreSQL connections. The coordinator and the primary owner need separate dedicated sessions even when they share a database. A layout change or incomplete result fails the request. The original maintenance implementation rejected reads while any bucket was moving. This is a maintenance-mode implementation. It needs narrower read fencing before online rebalancing.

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
2. On the installed pair, skip server and login creation and verify the five command permissions. Retire or rebind the private pre-cutover audit views before adoption because they depend on the original table identities. On a fresh isolated pair, split `link.sql` at the coordinator marker and bind a fresh link secret locally inside each transaction. Keep operator credentials out of the app.
3. On the coordinator install `compat.sql`, `write-coordinator.sql`, `recipient-coordinator.sql` and the coordinator sections of `claims.sql` and `mutations.sql`. Seed all placements before loading `insights-coordinator.sql`. Add `relationships.sql`, `import.sql`, `audience.sql`, `retention.sql` and finally `parents.sql`. Reload the PostgREST schema cache. The loop completion function accepts both call shapes through its optional message ID. Removing the old overlapping overload fails if dependencies remain.
4. Use the existing batch claim path exclusively. It holds Page and campaign locks, checks Stop and cooldown state and uses one token per batch. It claims the globally first eligible members across both owners. The receipt key includes the campaign, token and recipient. Full and partial retries must match the original payload. A foreign commit and the coordinator commit are separate. Reconcile uncertain outcomes before dispatching more messages.
5. The optional [Supabase maintenance runner](../supabase/functions/horizontal-balance/README.md) starts disabled and needs its own credentials. It only moves existing data during matching, fenced maintenance windows. New contacts route immediately to their assigned buckets. There is no Vercel cron and no automatic provider-level project resume.

## Integration checks

Run the standalone `scripts/horizontal/test-*.mjs` fixtures sequentially to bound memory use. The PGlite tests accept `TOKKO_TEST_TOOLS` pointing to the tool package manifest. The separate `test-fdw.mjs` needs an empty disposable PostgreSQL 17 cluster, listening only on 127.0.0.1 port 55838 with SCRAM and postgres_fdw installed. Supply the path to its temporary postgres password file as the first argument. It creates two temporary databases and isolated roles, and removes them afterward. It uses synthetic contacts only. It exercises migration rollback, private grants, resync, owner edits, a transfer with queued recipients, concurrent claims and receipt replay. A loopback link does not verify hosted TLS, PostgREST embed resolution or Supabase runtime limits.

Append `--volume` after the password file to generate a separate synthetic Page and draft. The volume fixture checks 294,510 unique contacts, 81,370 pending recipients, 368,331 inquiry events, 50,601 tag links and 55,398 failure records. It moves a populated primary bucket, resyncs the moved identities, verifies that the source bucket is empty and repeats the global counts. Its generated data and schema are suitable for routing tests. Actual storage, permissions, latency and restore behavior still require the hosted clone.

## Preflight on 29 December 2026 PHT

The read-only inventory planned 147,255 contacts per owner from a snapshot of 294,510 contacts. The largest bucket contained 102 contacts. The eight source relations occupied 318.03 decimal MB including indexes. A second staged half in the primary would push total usage above its configured 500 MB limit. Deleting tuples alone need not return this storage to the filesystem. Measure reuse and peak space on a clone before choosing the rewrite strategy.

The primary reported 10 enabled application triggers, two dependent views and 11 foreign keys pointing outside the eight relations. The views are contact interactions and inquiry episode facts. The shared parent tables are Pages, campaigns, tags, users and workflow automations. On DB2 these parent rows are absent. Preserve their authorization and deletion semantics at the coordinator. Rehearse the effect of a shared parent disappearing during a write. In particular, a Page delete on a legacy primary can cascade only to local data.

The DB2 upgrade was installed after a rollback rehearsal and a separate reverse migration check. All 107 baseline catalog entries matched after reversal. Postflight confirmed 13 views, zero assignments, zero horizontal contacts and no application access. The existing profile store remained separate.

## Paired backup and isolated restore

Run the release scripts from the maintained Windows root, using its protected environment, certificate, tools and backup directory. Paths below assume the 29 December release worktree.

```powershell
$release = '.worktrees/profile-release-20261228'
node --env-file=.env.local "$release/scripts/horizontal/backup-pair.mjs"
node "$release/scripts/horizontal/test-backup.mjs" <backup-id>
node --env-file=.env.local "$release/scripts/horizontal/audit-owners.mjs"
node --env-file=.env.local "$release/scripts/shards.mjs" profile-status
```

Use PostgreSQL 17 client tools under `outputs/horizontal-pg/client/pgsql/bin` and verified direct TLS. The paired export brackets the primary snapshot between DB2 observations with the same quiet transaction horizon. Any assigned writers, missing snapshot, unresolved move or changed DB2 horizon invalidate the attempt. This is a quiet-window consistency check for these application tables. It cannot provide distributed atomicity, freeze sequence advancement, or cover provider actions. Reconcile both databases, application totals and external receipts before resuming writes.

The version 2 manifest authenticates two PostgreSQL custom archives, both encrypted metadata files and an encrypted Storage byte stream. Interrupted directories without a valid manifest must never be used. Retry from a new pair after exporter loss. The original snapshot can only be reused while its exporting transaction survives. Keep the DPAPI key and ciphertext together under the restricted backup ACL. Test recovery under the same Windows identity. These local backups depend on the workstation and its profile.

Managed auth users and PostgreSQL large objects must be empty for this export. Supabase infrastructure, project settings, extension versions, Edge secrets, login rotation and external providers require separate recovery. Recreate the approved roles, Vault values and FDW servers and mappings from encrypted metadata using new credentials where needed. Never load live mappings or cron commands into a test environment. The primary Storage stream concatenates objects in metadata order, delimited by their byte lengths. Verify each length and object tag before re-uploading to a separate recovery project. Check sequence positions against restored high-water marks before writes. Recreate schedules only after reconciliation and only once.

Use a new ACL-restricted `rehearsal` subdirectory of the backup with a SCRAM-only PostgreSQL 17 cluster in `cluster` on 127.0.0.1 port 55839. The local postgres password file `local.pw` contains 32 random bytes encoded as lowercase hex. The cluster must be disposable. All commands below use local loopback mappings and check the data directory. They do not migrate production.

Run `node "$release/scripts/horizontal/restore-pair.mjs" <backup-id>`. Version 2 replays application grants on local placeholder roles, remaps foreign servers to loopback, checks the authenticated files and all local table counts, and verifies the routed views. Use `rehearse-online.mjs` with the backup ID and returned pair tag **only for a pre-online 009/005 restore**. For a current 011/007 restore, verify both journals, memberships, stopped drafts and the routing map without rerunning any installation. Stop and remove the disposable plaintext cluster and local password after verification.

### Historical pre-routing clone only

1. The following older rehearsals apply only to an unconverted profile clone.
2. Pass `<backup-id> <pair-tag>` to `node scripts/horizontal/rehearse-split.mjs`. It stages eight relations, compares ordered row digests, adopts the remaining primary records and invokes the coordinator migration and resync checks. Both owners must be reconciled before restarting anything. PostgreSQL cannot guarantee an atomic commit across this pair. If the DB2 commit succeeds and primary fails, keep writers paused, inspect both ledgers and restore a consistent pair before retrying. Never rerun the copy over a populated peer.
3. Use the same arguments with `rehearse-bulk.mjs` and `rehearse-schedule.mjs`. The first creates and rolls back a draft through the service role. The second tests the maintenance role and rolls back its local mock schedule. Neither can send a message.
4. Run `rehearse-cleanup.mjs` with those arguments after the preceding checks. It compares every legacy profile body before removing the old payloads and directory on the disposable peer, compacts affected relations and checks the combined queue. Dispose of the plaintext databases and stop the cluster.

The December 29 rehearsal split 294,512 identities and 81,370 pending memberships equally, with 58,727 manually stopped memberships. All 37,750 legacy profile bodies matched. A separate 1,000-recipient draft used both databases and rolled back. The first successful compaction measured 221.85 MB on primary and 182.21 MB on DB2. These are snapshot measurements on an isolated restore. Live storage, WAL, available disk and table bloat differ.

## Rehearsal checklist for a future legacy installation

- Repeat the paired restore with fresh snapshots. Confirm peak space and lock duration, including index rewrites. Check managed permissions and the two rebound views. Coordinate a write pause that covers inbound webhooks, imports, workers, user writes, verification and recovery. The application switch requires the same `TOKKO_HORIZONTAL_OWNERS=1` on the web and worker deployments. Keep the old schedules disabled after adoption.
- Verify hosted service permissions and filters through PostgREST. Benchmark the row-by-row guarded mutations and retention at production volume. Exercise distributed commit interruption and reconcile claims with dispatch disabled. Horizontal workers use the exact Page lease token for claims and the final batched dispatch check. An uncertain delivery retains a hold pending reconciliation. Never reset holds or re-arm recipients without evidence of the provider outcome.
- Verify the Edge Function bundle, private connectivity, Vault setup and actual host limits. Arrange a coordinated write pause for the initial transfer, complete the readback and rollback checks and verify restored scheduled workers without sending a test campaign.
