# Compute and database audit · 17 December 2026

The [paced delivery worker](paced-delivery.md) supersedes the temporary three-minute retry policy described below. Provider cooldowns still apply.

## Production baseline

The Vercel Hobby team used 2.630 of 4 active CPU hours and 216.3 of 360 GB-hours of provisioned memory in its rolling 30-day window at 10:12 PHT. The billing breakdown for 14–16 December averaged 0.393 CPU hours and 39.36 GB-hours daily. Unchanged demand would consume the remaining allowances in roughly 3.5 and 3.7 days. This projection assumes no substantial older usage expires in that interval.

The production project ran commit `c1380e7`. Function metrics for the 09:50–10:15 PHT buckets, including the incomplete last bucket, attributed 6.72 of 7.79 CPU seconds and 0.581 of 0.599 GB-hours to five scheduled campaign invocations. A second overlapping sample beginning at 10:00 PHT attributed 12.10 of 12.91 CPU seconds and 0.579 of 0.593 GB-hours to this route. Route history is limited to 30 minutes on this plan. These figures describe recent work and cannot establish a full-month route breakdown.

The scheduled handler acknowledges requests immediately. Its background work could run for 210 seconds and request an immediate continuation. Both Pages running the three current campaigns had five rate-limit strikes. Their saved pacing intervals were 750 and 5,000 ms. [Vercel's compute guide](https://vercel.com/docs/functions/usage-and-pricing) explains background work and memory charges during waits.

## Deployment behavior

Hosted background delivery on Pages with at least three strikes now allows about 21 seconds for new sends after setup. Existing deadline reserves, in-flight multipart completion, receipt checkpoints, Stop checks and provider recovery still apply. A progressing partial campaign saves a resume time at least three minutes ahead. The regular minute scheduler picks it up when eligible. The browser also respects this time. Healthy Pages retain the existing handoff. This trades throughput for fewer active seconds. Setup, provider waits and cleanup can extend total runtime.

At 10:39 PHT the first release handed off to a long run as one Page recovered below 500 ms spacing with five strikes still recorded. The follow-up uses the strike count for the entire slice, including its final handoff. The database controls strike reset. A fast interval alone no longer cancels the recovery budget.

No new SQL or changes to the scheduler, billing plan, leases or quota configuration are required. Revert the application to the prior production deployment if necessary. Let existing resume times expire normally.

## Database and shards

The primary used about 383 of 500 decimal MB. The main allocations were contacts (152 MB), inquiry events (78 MB) and queued recipients (69 MB). A sample showed 10 of 60 connections, no lock waits, 98.35% cumulative buffer hit rate and no invalid indexes. Eight historical deadlocks had no known reset date. No claims older than 15 minutes were observed. All 724 recorded cron runs in a three-hour sample succeeded. The separate retained HTTP sample had 384 successes and five 503s. All three dispatchers subsequently reported healthy. Two blocked imports required Facebook Page reconnection.

The ledger included `20261216_002`. All five shard triggers were enabled. DB2 responded at 11.4 MB and matched its registered identity. The coordinator was disabled and DB2 was in standby. Checks found zero remote references, queued moves, retired tokens, dirty buckets or published search buckets. Campaign processing stays on the primary in every mode. Keep standby until a separate data placement decision and verified reader rollout. See [sharding](sharding.md).

## Recheck

Use the linked project and a recent Vercel CLI. Compare like-for-like traffic, daily billing totals, completed receipts and pending queue age. Function summaries can be incomplete while background work is in progress. Never trigger a campaign to generate test traffic.

```powershell
npm run env:check:vercel
node --env-file=.env.local scripts/shards.mjs check
vercel billing usage --breakdown daily
vercel metrics vercel.function_invocation.function_cpu_time_ms --since 20m --granularity 5m --aggregation sum --group-by route --order-by value
vercel metrics vercel.function_invocation.function_duration_gbhr --since 20m --granularity 5m --aggregation sum --group-by route --order-by value
```

The shard check distinguishes configured capacity from eligibility for new shard assignments. An enabled layout must match both the registry and the configured fingerprint. Last run and pending counts help distinguish an idle worker from one that has never run.
