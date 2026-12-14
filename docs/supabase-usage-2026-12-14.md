# Supabase usage audit, 14 December 2026 PHT

This audit covers TOKKO project `ucirfbweulbvjxmvtiox`. The user's organization dashboard showed 0.92 GB of log ingestion, 3.20 GB of log queries, 1.20 GB of egress, 401 MB of database storage and 0.02 GB of file storage. The organization can include other projects. The dashboard database figure can lag the live database. The application targets 450 million bytes for its warning and 500 million bytes for its critical alert.

## Observations

The live database measured 385,764,499 bytes at the start of the audit. The earlier inquiry and campaign storage upgrade was already in place. Temporary test indexes estimated the impact of rebuilding the five nonunique contact indexes. Only three showed at least 500 KB in potential savings. Concurrent rebuilds of the name search and two last-interaction indexes recovered 6,406,144 bytes. The index definitions matched, all contact indexes were valid and 285,638 contacts remained. The live reading afterward was 380,226,707 bytes. Normal writes continued throughout.

| Largest live allocations | Decimal MB including indexes |
| --- | ---: |
| Contacts | 148.7 |
| Inquiry history | 84.5 |
| Campaign recipient queue | 78.5 |

In a 12-hour Logs Explorer sample, API gateway traffic accounted for 34,288 entries. A second, slightly later sample counted 10,537 campaign table requests, 4,369 batch receipt calls, 2,749 saved inquiry batch calls and 2,629 scan checkpoint calls. Of the 6,055 Postgres entries in the first sample, 5,748 were cron job messages. Counts identify common sources. They cannot be converted directly to billed bytes because log metadata and record sizes vary.

## Changes and operational boundaries

* A browser following a saved, already running send checks the Page lease in its authorized campaign read. While that lease is active, the browser waits up to 30 seconds before rechecking. It avoids an acquisition attempt and a campaign timestamp write. If the Page is free, the normal atomic acquisition still applies. The browser delay is never written as a provider cooldown.
* The campaign list starts at five seconds and backs off to ten, twenty and thirty seconds when unchanged. Progress resets the interval to five seconds. Hidden tabs skip these polls. The saved queue and Stop checks remain server-side.
* Supabase accepted the single `cron.log_statement=false` override with `--no-restart`. The original project had no cron statement override.

## Post-restart checks

Postgres restarted at 20:25:25 PHT on 14 December. The effective settings were `cron.log_statement=off` and `cron.log_run=on`, with neither pending a restart. Compare these settings using `pg_settings`. Check both job results and HTTP response codes because a successful dispatch can still return an HTTP error.

The five-minute windows beginning at 20:19:40 and 20:25:40 PHT each included 20 job runs. Routine cron messages fell from 40 to zero and Postgres entries from 42 to two. Across all sources each window had 79 entries. Check the project usage chart for billed ingestion. These samples only establish that the routine statements stopped.

## Recheck without downloading customer records

Migration `20261214_003` adds two service-only calls. On a fresh release install `database/migration_reduce_gateway_requests.sql` before the worker update. Existing workers can continue using the original functions. Roll back the app first if necessary. The new functions do not change the queue, scheduler or existing function definitions.

* `tokko_import_inquiry_groups` processes up to 40 contacts per gateway call. The importer caps the combined request at 800 events. The database passes ten contacts at a time to the original function. The per-contact results stay in order, and optional tag assignments still run at most ten at once.
* `tokko_claim_messaging_scan` loads a saved checkpoint in the claim transaction. The worker gets only the Page fields it uses and the checkpoint. The original time window, owner check, lease expiry, retry and cooldown rules still apply. A failed load rolls back the claim.

Run `node scripts/verify-gateway-batching.mjs` for the disposable SQL checks. The verifier uses the same local PGlite installation as the performance suite.

Run the following from the maintained checkout. The database audit reads aggregate counters and writes a private receipt. The optional CLI query scans a bounded log window and returns only counts. Use it for a spot check when investigating the usage trend.

```powershell
npm run env:check
node --env-file=.env.local scripts/audit-database-usage.mjs --expected-project ucirfbweulbvjxmvtiox --message-history
supabase logs --remote=ucirfbweulbvjxmvtiox --since 1h --sql "select source, count(*) as entries, sum(case when event_message like 'cron job%' then 1 else 0 end) as cron_messages from logs group by source order by entries desc" --output-format json
```

Compare similarly busy windows, especially around campaign sends. Check the daily ingest trend on the project-filtered organization usage page after 24–48 hours. Avoid routine full backups for diagnostics. A backup itself consumes egress. Do not delete queued recipients, historical contacts or customer records to lower a cumulative log meter.

See Supabase's [ingestion accounting](https://supabase.com/docs/guides/platform/manage-your-usage/logs-ingest), [Postgres log configuration](https://supabase.com/docs/guides/database/postgres/postgres-log-config) and [database size reporting](https://supabase.com/docs/guides/platform/database-size).
