# Background database growth on 14 December 2026

TOKKO project `ucirfbweulbvjxmvtiox` measured 380.23 MB at 02:11 PHT and 385.88 MB at 05:29 PHT. These are live PostgreSQL readings in decimal MB. The database warning is 450 MB and the critical alert is 500 MB. This audit covers database storage only. It does not measure log ingestion, log queries, file storage or egress.

## Background activity independent of the dashboard

Six campaigns were in background delivery and six saved contact imports were queued. At about 05:30, campaigns in progress had 216,336 recipients remaining. Another 216,079 pending recipients belonged to drafts. No new recipient rows were inserted between the two audit readings. An earlier increase between 06:17 and 07:17 PHT on 13 December coincided with the pending count rising from 244,538 to 437,093 and the queue growing by 37.50 MB.

| Allocation | Change from 02:11 to 05:29 | Of which indexes |
| --- | ---: | ---: |
| Inquiry events | +2.71 MB | +2.04 MB |
| Contacts | +1.57 MB | +1.57 MB |
| Raw outbound attribution | +0.60 MB | +0.64 MB |
| Packed campaign attribution | +0.25 MB | +0.02 MB |

Contacts had nine inserts and 5,152 updates. In a separate three-hour check, all 4,761 recently updated contacts were on Pages with queued imports. None had a last interaction in that window. In the hour ending around 05:39, 625 of 700 recorded inquiry events had occurred over ten minutes before collection. Imported Messenger history can therefore grow storage without fresh inbound activity. The hourly maintenance job had succeeded in all 24 runs checked.

## Production change

Migration `20261214_004` in `database/migration_reduce_background_index_growth.sql` replaced the four-column inquiry lookup with a B-tree on contact ID and event kind. Repeated values can [share B-tree entries](https://www.postgresql.org/docs/17/btree.html#BTREE-DEDUPLICATION). Page and time filters, the Page/time index, message uniqueness and all reporting functions remain in place. Time filtering within a contact may examine more rows, especially for contacts with very long histories.

The migration also lowered the per-table thresholds for [automatic vacuuming](https://www.postgresql.org/docs/17/routine-vacuuming.html). At the measured row counts, the update/delete threshold fell from roughly 45,600 to 2,800 obsolete versions for inquiries and 6,200 to 1,900 for contacts. This trades more frequent maintenance for earlier space reuse. It does not cap the size of retained history or guarantee a smaller file after each run.

After a private metadata backup and rollback preflight, the index went from 16,277,504 to 3,448,832 bytes. The preflight matched a complete seven-day-horizon report on a small Page and recorded zero business-table writes. The largest Page report completed separately before and after the change. Both tables were vacuumed automatically within one minute. All four minute jobs succeeded on the next two ticks. The live database went from 386.33 MB to 373.50 MB immediately, then 374.34 MB at 05:39 as the contact name index expanded. No retention periods, workers, saved queues, Stops, cooldowns or leases changed.

## Repeat the audit

Run from the maintained checkout. No worker is invoked.

```powershell
npm run env:check
node --env-file=.env.local scripts/audit-database-usage.mjs --expected-project ucirfbweulbvjxmvtiox --background --message-history
```

`background` counts current work and the last hour of collection. Counts can overlap. Enabled auto-tag Pages may be idle. `lastInterval` compares the two most recent completed snapshots. Only relations present in both top-eight lists are compared. The interval can include a migration, so check the timestamps before interpreting the changes. The audit adds no scheduled writes. Keep its receipts private.

For a fresh installation, check the ledger and the expected index definitions after `20261214_002` and `20261214_003`. Back up index definitions and table options, run the SQL with the final commit replaced by a rollback, and check the report and lock duration before applying. Skip an installed version. To reverse the change, restore the prior index before dropping the new one, restore the saved table options and reconcile the migration ledger in the same transaction. Leave the message packing and delivery functions intact.

## Follow-up on 14 December at 09:35 PHT

The 07:38 and 09:23 readings were 375.15 and 376.20 MB. The second interval included 1,909 outbound records and 863 inquiry events. Of those events, 778 were collected over ten minutes after they occurred. The database had six active background campaigns, seven queued imports and two separate imports blocked pending Facebook reconnection. The 493 delivery failures in that interval were classified as unavailable recipients.

Three database changes followed private metadata backups, ledger checks and production rollback tests. The migrations wrote no business records. The checkout contains the following files.

| Version and SQL file | Effect and verification |
| --- | --- |
| `20261214_005` • `migration_reuse_worker_log_space.sql` | Runs an ordinary vacuum every four hours on the two worker log tables. At 09:32 the scheduled run succeeded in 0.33 seconds. Both tables recorded the vacuum. The six-hour response lifetime and seven-day cron history remain intact. |
| `20261214_006` • `migration_batch_inquiry_counters.sql` | Applies one Page summary update per saved request. Preserves event validation, attribution, counter values and individual receipts. In a disposable test, 40 updates became one. The live import count advanced by 400 between 09:30 and 09:35, with 12 settings updates across all sources. |
| `20261214_007` • `migration_denser_campaign_blocks.sql` | New blocks use 16 buckets within each Page, source and hour. Lookup accepts the original 64-bucket layout and the new layout. Both retain the 40-message cap. A read-only grouping of 814 eligible records produced 31 projected blocks versus 64, with all paired fingerprints accounted for. This measures block count only. |

The live database read 376.31 MB at 09:35. This is too early to infer a sustained growth rate. Routine [PostgreSQL vacuuming](https://www.postgresql.org/docs/17/sql-vacuum.html) makes space reusable. It does not impose a storage ceiling. Existing campaign blocks stay in place until normal expiry. Checking two possible buckets can add some lookup work. A warm-cache trial of 100 absent IDs on the largest Page took about 13 ms with the new reader versus 11 ms before.

The 21:08 PHT recheck found a successful maintenance run at 20:17 and no failed maintenance runs in 24 hours. Use the audit command above to check `last_successful_maintenance`, `maintenance_failures_24h`, `jobHealth`, the last vacuum timestamps and `messageHistory`. The recent packing average includes blocks from both formats.

Run `node scripts/verify-worker-log-vacuum.mjs`, `npm run test:performance:sql` and `npm run test:release` for disposable regression coverage. To roll back log maintenance, unschedule only `tokko-worker-log-vacuum`. Restore all three prior public inquiry functions together before removing their two private helpers. To pause dense packing restore the prior packer only. **Keep the dual reader while any dense blocks remain.** Reconcile the ledger with the restored definitions. No manual worker dispatch is required.
