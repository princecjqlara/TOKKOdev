# Expanding TOKKO with additional Supabase projects

> Production now uses [horizontal ownership](horizontal-owners.md). The following procedures describe the earlier profile split. Keep the old profile and directory writers disabled on the converted pair.

With no stores configured the application uses the original project. Installing the coordinator sets the mode to disabled. An operator process registers the layout and runs batches. No public route starts a migration, creates a project, handles database passwords or calls a sender.

## Full contact ownership

Migration `20261228_004` installs a separate, initially disabled Supabase job named `tokko-contact-ownership`. The count in `indexed_contacts` refers only to search copies. Check the live owner counts separately.

```powershell
node --env-file=.env.local scripts/shards.mjs profile-status
node --env-file=.env.local scripts/verify-profile-reads.mjs
node scripts/verify-profile-ownership.mjs
```

At 350 decimal MB the Supabase job starts balancing the two configured owners. Every two minutes it compares the number of eligible contacts with the number owned by DB2 and moves up to 250 toward an equal split. An odd total allows one extra profile on either side. ID order breaks ties. Imports and deletions are included when the counts are recalculated. Once balanced, placement checks pause for 15 minutes. Pending edits can still flush every two minutes.

The primary enforces the contact ID and unique Page and PSID combination. It retains routing and audience fields for queue claims, joins and filters. A remote profile has one stable locator. DB2 holds the complete profile and enforces uniqueness on both identity keys. A search index entry or a routing row cannot serve as a second contact. Equal profile counts do not imply equal disk usage.

An upsert on the same Page and PSID preserves the owner. For a DB2 profile, changed values on the primary are pending edits that take precedence on reads. The worker groups up to 500 edits, updates the existing DB2 records in place and verifies all changed fields before clearing local details. A concurrent edit stays pending for a retry. During a DB2 outage pending edits are retained and missing details fail closed. Deletion and explicit restoration retire the prior locator for cleanup on a subsequent run. Best-time scheduling checks the selected profiles before writing any campaigns. Keep the legacy detail-only mover disabled.

### Installation and activation

For a pre-split snapshot on the maintained Windows account, run `node --env-file=.env.local scripts/backup-profile-split.mjs`. It checks the installed migration ledgers. It saves the affected tables under the private `.vercel/private-backups` directory. Keep the manifest, encrypted files and Windows DPAPI key together. Verification reads every file back and checks authentication, SHA-256 and row count. The snapshots cover the ownership and directory data only. Each database has its own repeatable-read snapshot. The key requires the original Windows account. Keep that account accessible for recovery.

DB2 migration `20261228_005` in `profile_read.sql` adds the service-only direct reader. Apply it after the DB2 profile store and before deploying the direct reader. Each request pairs contact IDs with stable locators selected by the authorized primary query, grouped by Page in batches of up to 500. The server validates the returned identities and versions. Keep the overlay reader active while any edits are pending. Run `verify-profile-reads.mjs` after at least one successful ownership batch. It checks up to 500 live contacts, including isolation between Pages. Allow an in-flight edit to finish and rerun if necessary.

For the stable ownership upgrade, first deploy the application reader that prioritizes pending edits. After backup and rollback preflight apply DB2 migration 20261228_006 (profile_unique.sql). Existing duplicates block this step and require reconciliation. On the primary apply profile_update_link.sql and profile_stable.sql together for migration 20261228_005. Verify the next scheduled run and pending edit counts. Stop the ownership job before reverting these migrations and flush or recover any outstanding edits before changing readers.

1. Verify the two project identities, migration ledgers, capacity and backups. Preflight inside rollback transactions. DB2 uses `profile_store.sql` and `profile_role.sql`. The primary uses `profile_link.sql`, `profile_owner.sql` and `profile_schedule.sql`. Bind the same fresh random secret as the transaction-local `tokko.profile_link_secret` in both installations. Never log or commit this value. Confirm the primary can connect through the restricted role with certificate verification.
2. Before enabling, verify recoverable backups of both databases, deploy the reader changes to all app instances, and check the contact list, sync and best-time bulk paths. The old app cannot hydrate `profile_version`. Keep the ownership job disabled until the production build is verified. The search directory can run independently.
3. Run `profile_mode.sql` in a transaction with local `tokko.profile_mode` set to `split`. Only after the preceding checks, set local `tokko.profile_readers_verified` to the primary project reference and `tokko.profile_backups_verified` to `both` in that transaction. Preflight with rollback first. Check the first normal scheduled batch with `profile-status`. A large initial migration can increase storage while old row versions are recycled. Monitor both databases and pause on any unresolved audit discrepancies.
4. Use `pause` to stop the scheduler while keeping all readers available. To return profiles to the primary, check available space and use `restore`. Confirm zero DB2-owned contacts and no broken references before `off` or rolling back any reader. Resolve unexpected unreferenced records against the backups before removal. The scheduled job never invokes a sender.

## Automatic DB2 directory operation

Supabase Cron on the primary runs `tokko-db2-directory` every two minutes. It runs independently of Vercel and the operator PC. It uses a transaction advisory lock shared with the CLI and has at most one outstanding batch. The 350 MB threshold uses decimal MB. Once activated, the directory stays on after compaction. Daily discovery adds new Pages with contacts. Smaller Pages use 16 buckets. A Page reaching 10,000 contacts is promoted to 256 and rebuilt before publication.

Directory mode copies contact IDs, names and sort timestamps. The primary retains routing and audience fields. Ordinary lists can use a complete, clean directory when the application's private `TOKKO_SHARDS` setting has DB2 active. Incomplete or changing directories fall back to the primary. Bulk selection and queue transactions remain on the primary. This mode adds a search copy and does not reduce primary storage.

The scheduler uses the average contacts per bucket to target up to 20,000 entries per batch, with a maximum of 96 buckets on one Page and 100 expired versions per tick. Initial batches use 16 buckets. Idle runs skip remote work except for periodic health checks. An outage triggers backoff. The worker retries after recovery. A paused DB2 still requires a Supabase dashboard resume. Never place a management token or service key in the network queue. A primary size of 475 MB or a store size of 420 MB puts new copies on hold.

### Installation and recovery

Check the ledger, back up metadata, preflight both transactions with rollback and apply only missing compatible migrations. The existing coordinator and registered DB2 must be in directory mode. The migrations use built-in PostgreSQL and the existing pgcrypto, Vault, pg_net and pg_cron extensions.

1. On DB2 apply `database/shards/directory_batch.sql` for store version `20261228_001`. Confirm the identity matches the primary registry.
2. Generate a dedicated high-entropy random secret and use parameterized Vault calls to store it as `tokko_directory_channel_v1` in both projects. Set `tokko_directory_public` on the primary to DB2's publishable key. Never reuse an application secret. Keep secrets out of migrations, shell arguments and logs.
3. Apply `database/shards/hosted_store.sql` on DB2 for version `20261228_002` and refresh the API schema cache. Apply `database/shards/hosted_directory.sql` on the primary for version `20261228_001`. The only new anonymous RPC accepts authenticated encrypted batches. A duplicate nonce returns the same signed receipt. The primary publishes only after checking nonce, signature, bucket hashes, generation and reservations. Concurrent edits remain dirty.
4. Apply `database/shards/all_pages.sql` on the primary for version `20261228_002`. Then apply `store_batch_capacity.sql` on DB2 before `primary_batch_capacity.sql` on the primary for version `20261228_003` in each ledger. Both patches check their function baselines.
5. Check the scheduled runs and the aggregate results below. For maintenance, pause the cron job after the pending batch settles. The CLI refuses writes while the hosted job is active or a batch is pending. Keep DB2 available if any authoritative references exist. A rollback can stop the schedule and revert application search to standby. Preserve both databases and Vault entries during recovery.

```sql
SELECT activated,last_status,last_ok,refreshed,failures,store_bytes FROM tokko_operator.state;
SELECT count(*) AS pending_batches FROM tokko_operator.pending;
SELECT count(*) AS outstanding_edits FROM app_private.shard_dirty;
```

```powershell
node scripts/verify-shard-automation.mjs
node --env-file=.env.local scripts/shards.mjs check
node --env-file=.env.local scripts/shards.mjs hosted-status
node --env-file=.env.local scripts/shards.mjs verify-directory
node --env-file=.env.local scripts/verify-live-directory.mjs
```

The comparison checks counts and the first 25 sorted IDs for a list and a name search on each ready Page. It also checks that the primary can resolve those list IDs using the Page and PSID filters for specific bulk selections. It prints only aggregates and never sends messages. Exit code 2 can indicate incomplete coverage or concurrent changes. Check the result counters before investigating.

The first scheduled run queues a request. A subsequent run verifies the receipt before publishing and may queue the next batch. A successful cron invocation alone does not prove the data was refreshed. Check `last_ok`, `refreshed`, `failures` and the pending timestamp. While a Page has outstanding edits its contact list reads from the primary.

The full audit compares every bucket's sorted IDs, names and timestamps using database-side digests. Run it on demand. It requires both private session pooler URLs. A pending edit counts a bucket whose contents changed and still have a corresponding dirty marker. An unexpected mismatch, missing bucket or ownership failure requires investigation. The audit does not log raw contacts or tokens.

## What can move

| Work | Placement |
| --- | --- |
| Sign-in, access checks, Page identity, contact IDs, names, PSIDs, tags and current activity | The original TOKKO project remains authoritative. |
| Contact list and name search on large Pages | In directory or balance mode a derived index on data projects holds contact ID, name and a microsecond sort key. Ordinary searches can read all participating projects in parallel. |
| Detailed best-contact hours | The complete JSON array can move to one immutable object. The primary keeps the best single hour and a reference. A fresh import can immediately replace that reference with updated local data. |
| Delivery failure diagnostics | The full diagnostic can move. Its kind remains local for unavailable-recipient checks. |
| Campaign definitions, queue, receipts, manual Stops, cooldowns, Page leases, webhook ingestion and inquiry analytics | Central transactions are unchanged. There is one campaign scheduler. Never copy its schedules to a data project. |

Adding a database does not eliminate the primary's storage or throughput limit. The search index duplicates some fields. A 50/50 contact distribution does not mean a 50/50 split of database bytes. Replacing a JSON value creates a new tuple. Allow room for updates, indexes, retired versions and vacuum. Measure actual free space and query latency on a representative staging copy before balancing. PostgreSQL can reuse space without immediately reducing reported disk size.

## Placement and failure behavior

The worker hashes the canonical Page UUID and exact PSID into one of 256 buckets. Below 10,000 contacts it keeps each Page together. A daily check promotes large Pages and never automatically merges them. Capacity-weighted rendezvous hashing gives each group a stable winner. Holding capacities and membership states fixed, adding one project changes only assignments won by that project. Contact payloads may stay on the primary. Search buckets use only secondary stores.

- **growth** leaves existing data alone. New records enter the primary transaction first. Eligible new values can then move. Turning off balancing also retires derived indexes and switches browsing back to the primary.
- **balance** scans bounded batches, maintains the search index and processes new values. A project at 85% of its configured budget stops receiving assignments. It becomes eligible again below 75%. A change in eligibility starts a new scan. Capacity is measured using database bytes. CPU, network and provider limits require separate monitoring.
- **restore** rehydrates references on the primary and disables indexing. It requires all original stores to remain available.

New references use a fresh random token. Copy and read-back verification run outside application locks. The primary publishes only when the source JSON and owner still match and the worker generation is current. Interrupted copies have an expiring reservation. A competing worker cannot publish a newer batch under an old layout. Old authoritative objects are eligible for collection after seven days. Replaced search projections are eligible after 15 minutes. Run collection regularly, including after contact deletion. Do not use a retired token to restore data manually.

A failed authoritative read returns a retryable error. An unavailable search projection can fall back to the complete primary query. Search acceleration is limited to ordinary lists and simple name searches with up to 100 contacts per page and up to 1,000 results including the offset. Tag, date, eligibility, cursor and bulk-selection queries keep their original SQL. A Page must have all 16 or 256 expected buckets and no outstanding invalidations. The server rechecks the index after reading the authorized contacts. Changes during a rebuild stay dirty until the next refresh. Constant edits can prevent acceleration. Check the fallback query cost on busy Pages.

## Local verification

Run from the maintained repository. The SQL test uses three disposable PostgreSQL engines, never the configured project. It uses the same local test tools directory as the performance tests. If that directory is absent, install the test dependency with `npm install --prefix outputs/campaign-scale-tools --no-save @electric-sql/pglite@0.5.15`.

```powershell
npm run env:check
npm test -- shards contacts/route.test.ts tracked-bulk-message/route.test.ts recipients/route.test.ts
node scripts/verify-shards.mjs
node --env-file=.env.local scripts/shards.mjs check
```

The last command performs read-only hosted checks. The SQL connection verifies the certificate and host. Supply the official [Supabase database CA](https://supabase.com/docs/guides/platform/ssl-enforcement) via `TOKKO_SQL_CA_FILE` or the ignored path `.vercel/tokko-shard-prod-ca-2021.crt`. Use the maintained connection format with no URL query parameters. Do not turn off TLS verification.

## Adding a project

1. Provision a new, dedicated empty Supabase project in an approved region. Verify backups, restore capability and access controls. Keep the original eight TOKKO variables intact. Do not import historical settings. Read [the environment guide](environment.md) before a change.
2. In the protected server environment set `TOKKO_SHARDS` to a JSON array. Each element has a stable lowercase `id` such as `east`, a 20-character Supabase `project` reference, its private backend `key`, a positive integer `limitMB` in decimal MB, and `state` of `active`, `standby` or `drain`. Use a dedicated private secret manager. Do not paste credentials into chat, expose them as public environment variables or add them to version control. `TOKKO_PRIMARY_LIMIT_MB` defaults to 500. Keep IDs and projects bound permanently. Rotate secrets without renaming nodes.
3. The installer alone needs `TOKKO_NEW_DATABASE_URL` for the new project. Keep that value off the hosted app. Use `node --env-file=.env.local scripts/shards.mjs install east` for a rollback-only schema check. The store installer rejects a project with existing public tables or the primary identity. For the coordinator use `install primary`. Its migration requires ledger entry `20261216_001` and installs `20261216_002`. Review the current ledger first. Never replay prior queue SQL. The CLI applies the paired SQL files in one transaction. Do not run individual fragments.
4. After a verified backup, set the operator-only `TOKKO_BACKUP_VERIFIED_FOR` to the exact project reference for this installation. Append `--apply` to the corresponding install command. The installer repeats preflight and skips an installed version. The coordinator is installed only once. Remove installation-only values afterward.
5. Run `check` and verify every project before using it. Deploy all updated readers with the same private store list after `npm run env:check:vercel`. Confirm contact listing, best-time scheduling previews and failure reporting in staging, then confirm the admin capacity panel can read each store. Do not roll back to an older reader while any reference exists.
6. Only after verifying the deployed readers, set the operator-only `TOKKO_SHARD_READERS_READY` to the maintained primary project reference. Suspend the hosted directory job and verify there are no pending batches before manual layout changes. For manual operation start with `register growth`. Use `run growth 10` for up to ten bounded iterations per invocation. For historical balancing, switch both commands to `balance`. A stale worker refuses a different layout. Keep one worker per coordinator.
7. Monitor admin capacity and worker results. Run `collect` on a separate regular schedule after verifying backup retention and deletion requirements. Each invocation processes up to 100 expired tokens. Provision collection throughput to exceed the rate of superseded versions. Monitor the maintenance tables as well as the data stores. Do not clear queues, replay sends or test a campaign worker to validate setup.

All action names above follow `node --env-file=.env.local scripts/shards.mjs`. For DB3 and later, append a new store, install just its schema, refresh readers, verify and register the expanded list. Existing projects keep their IDs and schemas. `standby` and `drain` are excluded from new placements. Only balancing migrates existing values away from an excluded store.

## Recovery

Stop the operator scheduler on a persistent verification error. Preserve both databases, configuration and retirement records. Reads still require each referenced store. Correct its connectivity and rerun the same batch. For a full rollback reserve enough primary space, register restore, then run restore repeatedly until idle. Verify no remote references remain, including after any concurrent writes, with these read-only counts.

```sql
SELECT count(*) FROM public.contacts WHERE jsonb_typeof(best_contact_hours)='string';
SELECT count(*) FROM public.campaign_delivery_failures WHERE diagnostic ? '_tokko';
SELECT count(*) FROM app_private.shard_directory;
SELECT count(*) FROM app_private.shard_pending;
```

Confirm all four are zero and reconcile with backups before removing the new readers. Keep retired versions through the recovery window. Never restore the primary independently of the stores to which its backup refers. This release does not automatically delete projects or remove schema objects.
