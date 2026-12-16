# Expanding TOKKO with additional Supabase projects

This is an opt-in release. With no stores configured the production application uses the existing project. Installing the coordinator sets the mode to disabled. A separate operator process must register a layout and run batches. No public route starts a migration, creates a project, handles database passwords or calls a sender.

## What can move

| Work | Placement |
| --- | --- |
| Sign-in, access checks, Page identity, contact IDs, names, PSIDs, tags and current activity | The original TOKKO project remains authoritative. |
| Contact list and name search on large Pages | In balance mode a derived index on data projects holds contact ID, name and a microsecond sort key. Ordinary searches can read all participating projects in parallel. |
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

A failed authoritative read returns a retryable error. An unavailable search projection can fall back to the complete primary query. Search acceleration is limited to ordinary lists and simple name searches with up to 100 contacts per page and up to 1,000 results including the offset. Tag, date, eligibility, cursor and bulk-selection queries keep their original SQL. A Page must have all 256 buckets and no outstanding invalidations. The server rechecks the index after reading the authorized contacts. Changes during a rebuild stay dirty until the next refresh. Constant edits can prevent acceleration. Check the fallback query cost on busy Pages.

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
6. Only after verifying the deployed readers, set the operator-only `TOKKO_SHARD_READERS_READY` to the maintained primary project reference. Start with `register growth`. Run the CLI on a trusted scheduler using the same private configuration. Use `run growth 10` for up to ten bounded iterations per invocation. For automatic historical balancing, switch both commands to `balance`. Registration changes are explicit. A stale worker refuses a different layout. Keep one worker per coordinator. No scheduler is installed automatically.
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
