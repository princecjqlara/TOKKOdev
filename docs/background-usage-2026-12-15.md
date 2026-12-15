# Background usage on 15 December 2026

These two database migrations apply to TOKKO Supabase project `ucirfbweulbvjxmvtiox`. The application and Vercel settings are unchanged. The 20:51 Manila time audit counted 57 successful sync responses, 27 successful tag responses and 15 successful campaign acknowledgments over the prior hour. The counts include only scheduled responses with matching route headers.

## What changed

* `20261215_001` in `migration_reduce_background_usage.sql` leaves the minute scheduler in place. When ongoing history imports are the only eligible work and the dispatcher is healthy, a sync request within the past 90 seconds suppresses another automatic sync. This normally spaces slices two minutes apart under continuous load. A first attempt, zero progress, interrupted job or retry can still trigger the original dispatch path. All eligibility, lease and cooldown checks still apply. Manual requests, exports and campaign delivery do not pass through this new check.
* For a completed scan on a Page with no inbound activity in the last 24 hours, the fallback interval is now 60 minutes. A Page with recent inbound activity retains its 30-minute fallback. New inbound activity after the last completed check, retries, saved cursors and unfinished scans retain their original eligibility. The longer fallback may delay discovery of changes that arrive without a recorded inbound event.
* `20261215_002` in `migration_reuse_delivery_failure_space.sql` rebuilds the two existing failure indexes and lowers the table's automatic vacuum threshold to 500 plus 2% of estimated rows. Rebuilding briefly locks the indexes for writes. The live indexes shrank from 5,775,360 to 3,342,336 bytes. The heap stayed at 13,189,120 bytes. The database went from 393,530,515 to 391,097,491 bytes. The change preserves failure details and retention. Rebuilding provides one-time savings and vacuuming helps PostgreSQL reuse space after existing cleanup.

Automatic history backlogs can take longer to finish. The timing changes reduce peak request frequency. Total CPU, memory and log ingestion savings depend on how much work remains and need to be measured over comparable periods.

## Verification

Run from a checkout with the maintained project environment. The optional worker metrics are aggregate only. The overlap count includes distinct Page and contact pairs in multiple active background queues, including processing claims. Overlap alone does not establish duplicate content or delivery.

```powershell
npm run env:check
node scripts/verify-background-usage.mjs
node --env-file=.env.local scripts/audit-database-usage.mjs --expected-project ucirfbweulbvjxmvtiox --background --worker-usage
```

The disposable tests use the performance suite's PGlite installation. Set `TOKKO_TEST_TOOLS` to the package path of that installation if it is outside this checkout. The tests isolate the new timing conditions and check rollback, replay rejection and 5,000 synthetic failure records. The live preflights separately validated the installed worker definitions, job schedules, grants, index definitions and absence of business-table writes. Check normal scheduled responses without dispatching a sender.

## Deployment and reversal

Both versions are installed. Do not replay them. For a database at the matching baseline, back up the ledger, job definitions, current function definitions and grants, failure indexes and table options privately. Run each migration in order with its final commit replaced by a rollback before applying it. Verify the two index definitions, table identity, cron jobs, grants and business-table write counters. Defer a rebuild if locks are busy or the expected space savings have disappeared.

To reverse, verify the current definitions and check for later migrations first. Restore the saved failure-table options and the previous definitions of `app_private.tag_scan_due(public.pages)` and `app_private.tokko_saved_data_workers()` from the private metadata backups in reverse migration order. Reconcile the corresponding ledger entries transactionally. The index definitions are identical before and after the rebuild, so physical free space needs no reversal.
