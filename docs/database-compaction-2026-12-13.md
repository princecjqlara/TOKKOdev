# TOKKO production database compaction, 13 December 2026 PHT

Supabase project `ucirfbweulbvjxmvtiox` had 7.37 GB available on its data volume. The database occupied 623,094,931 bytes before maintenance. The configured warning and critical thresholds were 450,000,000 and 500,000,000 bytes.

| Completed operation | Database bytes measured afterwards |
| --- | ---: |
| Rebuild the four inquiry indexes concurrently, one at a time | 550,554,771 |
| Compact scheduler run history | 528,526,483 |
| Compact HTTP response history | 507,186,323 |
| Compact inquiry history | 480,709,779 |

Each concurrent rebuild preserved its index definition. The primary-key rebuild hit a lock timeout on the first attempt. The original primary key remained valid. Its incomplete replacement was checked for constraint dependencies and removed before retrying.

The three table rewrites ran between scheduled ticks with short lock and statement timeouts. Run history retained 40,661 rows and HTTP history retained 993 rows across their respective rewrites. The inquiry rewrite took 10.6 seconds. All 260,025 inquiry rows through the pre-rewrite maximum ID matched in count and aggregate row checksum. All four inquiry index definitions and table constraints matched, and every index on the three rewritten tables was valid and ready.

The next three minute ticks succeeded for campaign delivery, auto-tagging, saved-data workers and subaccount expiry. All 13 HTTP responses observed in that verification interval were successful.

Run the following read-only audit from the maintained checkout to measure current headroom. It compares the database size in bytes with the configured limits and includes the scheduler and HTTP tables in its largest-table report. The saved receipt is private under `.vercel/usage-audit/`.

```powershell
node --env-file=.env.local scripts/audit-database-usage.mjs --expected-project ucirfbweulbvjxmvtiox
```

The immediate reduction was 142,385,152 bytes. Compaction recovered unused space once. New inquiries, campaign activity and scheduler history continue to consume space.
