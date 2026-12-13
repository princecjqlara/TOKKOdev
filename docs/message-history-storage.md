# Message history storage

The 14 December read-only audit measured 505,359,507 database bytes against the configured 500,000,000-byte critical alert. Inquiry history occupied 131,186,688 bytes and outbound attribution occupied 82,780,160 bytes, including indexes. Of 159,662 outbound rows, 51,228 had send times in the preceding 24 hours. Export jobs occupied about 131 KB. Keeping shared history in the browser would make reports depend on a particular device and would expose customer data on shared machines.

## What changes

* Migration `20261214_001` rewrites the inquiry table with a 32-byte digest in place of each provider ID. The computed `event_key` changes from `message:<id>` to `sha256:<hex>`. Direct SQL consumers of `tokko_inquiry_events.message_id` must use `message_digest`. The app uses the ingestion RPCs. There is no change to the inquiry retention policy.
* Both export paths submit at most 100 authorized Messenger IDs to `tokko_export_attribution`. The service-only RPC matches recent rows first, then compact blocks. Messenger supplies the CSV message ID, content and send time. The database supplies the campaign, sender and message kind.
* Migration `20261214_002` adds a bounded packing step to the existing hourly cleanup. Campaign attribution at least one hour old moves into private blocks of up to 40 entries grouped by Page, source metadata, hour and lookup bucket. Each entry stores a 128-bit prefix of SHA-256 and a second fingerprint tied to the contact and message. These fingerprints cannot reconstruct the original identifiers. The packed store omits individual attribution row IDs and exact send times. Manual, welcome and automation records keep their existing representation.
* The existing retention interval applies to blocks using the last creation time in each block. This can add up to one hour before expiry, plus scheduling and batch delays. Moving rows into blocks does not count as expiry. Neither operation touches campaign recipients, customer records, manual Stops, cooldowns or leases.

## Release order

1. Read [environment settings](environment.md) and `config/deployment.json`. Run `npm run env:check`, `npm run test:performance:sql`, `npm run test:release` and `npm run env:check:vercel`. Check the target and migration ledger. The migrations for `20261213_001` and `20261213_002` are included here for local test parity. Never replay them over an upgraded database.
2. Before making irreversible changes, protect and verify a private restorable backup of the two affected tables and their schema, functions and grants. Preflight each pending migration in a transaction ending in `ROLLBACK` in place of the final `COMMIT`. Check the exact migration files, worker schedule, lock duration, free disk, episode results and row counts. The inquiry rewrite takes an exclusive lock. Use a low-traffic window and abort if locks are busy.
3. Apply only `database/migration_compact_message_history.sql` first. Verify the unchanged episode facts, the new digest key, and the service-only RPC. This step leaves all outbound records in their original table.
4. Deploy both export readers and verify them before applying `database/migration_enable_campaign_packing.sql`. After packing starts, keep the new readers even if packing needs to be paused. The old application cannot resolve packed rows. To pause further packing, restore the previous cleanup function and grants from the backup while retaining the readers, blocks and lookup functions. Reversing one-way keys requires the protected backup and reconciliation of any later writes.
5. Observe normal hourly maintenance and scheduled workers without dispatching a sender. Run `node --env-file=.env.local scripts/audit-database-usage.mjs --expected-project ucirfbweulbvjxmvtiox --message-history` to track sizes and eligible, raw and packed campaign entries in a single read-only snapshot. Allow for new sends and ordinary expiry. PostgreSQL can reuse freed pages before it returns disk space. The synthetic test compacts tables in a disposable database. No production table rewrite is scheduled by the packing job.

## Local measurements

The disposable PostgreSQL test uses 10,000 synthetic records per category, with 88-character provider IDs for nearly all records. The 12 simulated campaign groups produced 858 blocks averaging 11.7 messages each. A read-only grouping of the eligible live rows projected 13,600 blocks for 158,744 records at the time of the check. Actual hourly batch boundaries can produce additional blocks.

| Storage including indexes | Before in bytes | After in bytes | Reduction |
| --- | ---: | ---: | ---: |
| Inquiry events | 5,029,888 | 4,268,032 | 15.1% |
| Outbound events plus campaign blocks | 4,096,000 | 638,976 | 84.4% |

These figures measure compacted test relations. They exclude the rest of the database. New traffic, index utilization and free space in partially filled pages all affect live disk use.
