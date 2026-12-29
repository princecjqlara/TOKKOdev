# TOKKO production verification, 29 December 2026

Times are UTC. Scope covers tokkomessenger.vercel.app, Supabase primary ucirfbweulbvjxmvtiox and DB2 loqtapnuzakkpadpdpqn. This report contains aggregates only.

## Release and change control

The starting deployment dpl_At6QywqHs8XrvMDgTA9eqAFJLfDL pointed to feature/horizontal-owners at 1305203. The maintained root used a different branch. Production source comparison found only the three admin shard files differed among 378 compared application, public asset and configuration files. Deployment dpl_8ngtXjS3XE8R6q1HLh3GQ6sBRLD1 reached READY on the production alias and matched all 378 compared files in the release worktree. The URL returned 200. Anonymous admin and capacity callback requests returned 401. A direct service-role call to the production capacity RPC returned 200. An authenticated administrator browser session was not available for end-to-end UI verification.

The root environment passed 32 local checks and 113 with Vercel. The release worktree has no local secret file. Its own checker initially reported missing values, then passed 26 local and 107 hosted checks with the maintained root environment explicitly supplied. No operator settings were copied to Vercel.

| Ledger | Before | After |
| --- | --- | --- |
| Primary application | 20261228_005 | unchanged |
| DB2 store | 20261228_006 | unchanged |
| DB2 owner schema | 20261229_002 | unchanged |
| DB2 routing | 20261229_005 | 20261229_006 then 007 |
| Primary routing | 20261229_009 | 20261229_010 then 011 |

Both pairs of SQL changes passed transactional rollback with the original ledger, function and ACL fingerprint and capacity state restored. DB2 was committed first. The prior coordinator could read its extended views. Two primary attempts encountered lock contention (55P03). No lock timeout was raised. The successful rollback took 6.20 seconds, and the guarded primary installation took 5.75 seconds. Activation passed a separate rollback and commit after the post-install ownership audit. No cutover, legacy queue or profile migration was replayed.

## Recovery evidence

Seven recent incomplete directories lacked manifests. Five contained zero primary archive bytes. No retained evidence identified the exact disconnect origin for each historical attempt. An empty output can also occur during normal catalog discovery. Client 17.6 and servers 17.6 and 17.12 were compatible. No fatal version or certificate error occurred. Both direct hosts resolved to IPv6 and negotiated TLS 1.3. Pooler names resolved to IPv4. Aggregate session abandonment and termination counters do not establish who interrupted individual historical attempts. The session defaults were 120 seconds for statements and no idle transaction timeout. Concurrent dump load, the pooler and the network remained possible contributors. Direct exporter sessions and serial dumps succeeded twice without retries. No provider-level CPU, pooler saturation or network trace established a single cause.

| Recovery point | Primary dump | DB2 dump | Authenticated payload | Restored application tables |
| --- | ---: | ---: | ---: | ---: |
| 05:48:32 before installation | 45.829 s | 57.569 s | 108,443,430 bytes | 73 + 23 |
| 06:12:38 after installation | 49.269 s | 50.701 s | 108,517,465 bytes | 76 + 24 |

Both pairs include two PostgreSQL custom archives, encrypted control metadata for each project, and 22 Storage objects totaling 17,253,113 bytes. Verified AES-GCM, SHA-256, authenticated manifest, local table counts, routed reads, bucket epochs and sorted queue digests. Snapshot timestamp differences were 244 ms and 175 ms. Acquisition required a quiet transaction horizon on DB2 bracketing the primary snapshot and no in-flight assigned primary transaction. This is application-level coordination, with no atomic distributed commit or provider-wide point-in-time guarantee. Sequences and external effects require independent reconciliation.

Loopback restores used fresh SCRAM clusters, application grants, placeholder roles, local FDW mappings and no dispatch or scheduler extensions. Nine schedule definitions were archived without activating them. Managed Supabase services, live Vault, Storage buckets, external credentials and production DNS were not recreated. Both disposable clusters and plaintext passwords were removed. Recovery depends on the protected Windows account. No independent off-site recovery or hosted backup schedule was established.

## Integrity and sizing

| Measurement | Before | Post-deployment check |
| --- | ---: | ---: |
| Primary allocated bytes | 230,395,027 | 230,681,747 |
| DB2 allocated bytes | 177,649,331 | 177,878,707 |
| Primary contacts | 147,263 | 147,263 |
| DB2 contacts | 147,262 | 147,262 |
| Primary pending | 40,685 | 40,685 |
| DB2 pending | 40,685 | 40,685 |
| Ready buckets | 2,048 + 2,048 | 2,048 + 2,048 |

Across both owners the physical audit covered 294,525 contacts, 50,601 tag links, zero workflow states, zero contact outbound events, 368,706 inquiry events, 81,370 recipients, 1,144 hourly rows and 19,506 failure diagnostics before scheduled retention. No dangling child reference, misplaced contact, duplicate ID, duplicate identity, duplicate membership or dispatch hold was detected. No application schema usage grants were observed on the horizontal schemas for anonymous, authenticated or service roles. The queue matched all 13 draft totals after accounting for sent and failed recipients. Eight manually stopped drafts retained 58,727 memberships. No sender was invoked for validation, and no cooldown, claim or lease was reset.

The first post-install sample measured 87.38 and 85.80 MB of indexes and estimates of 31 and 114 dead tuples. The projects were below 350 MB even though their allocated size difference exceeded 50 MB. No DB3 or paid capacity change was justified. A 4x transfer allowance and 8 MB reserve beneath 350 MB leave additional space under the 500 MB budgets. They cannot guarantee provider disk, WAL, TOAST expansion or concurrent workload capacity. Both high readings trigger an expansion recommendation. Live data and population must improve jointly before planning. Allocated size alone cannot cause repeated moves.

At 06:18 the preceding day had 39 new contacts and the preceding seven days had 3,299. The current average bucket has about 72 contacts. One typical move per four-hour tick represents about 432 contacts per day, with a hard cap of 768. New contacts are distributed already, so this capacity should be compared with differential growth. The history since cutover is too short to justify multiple moves per tick. Adaptive acceleration was not enabled. Monitor the 30-day samples and transfer timings for persistent skew. The current policy cannot evacuate a project whose non-sharded tables account for the excess.

## Maintenance and operations

At 04:17 the hourly task timed out in routed mutation and at 05:17 in inquiry cleanup after 122.72 s. Migration 009 was installed at 05:27:44, after those failures. The most recent successful internal row was then 03:17. Remote row-by-row deletes required repeated owner lookups and acknowledgements. There were zero 90-day expired inquiries and zero potential orphan groups on either owner. The new terminal path retains the eligibility rules and checks active claims, leases, manual Stops and holds. Batches are capped at 256 across both owners. On the clone all 6,545 eligible failures were processed in 26 nonempty batches, then rolled back with 81,370 queued recipients preserved. The first live run at 06:17 succeeded in 27.76 seconds. The matching internal row confirmed success and 256 deletions. That left 6,289 of the original backlog. At most 6,144 rows can expire daily, compared with 617 failure records created in the preceding day still present at the check. Large campaigns can exceed that rate. A sustained expiration rate cannot be inferred from retained rows alone.

See [operations and recovery](horizontal-owners.md) for pause, reconciliation, rollback and restore procedures. The web rollback target is the preceding horizontal deployment. Preserve SQL fences and all active journals even during a web rollback. Never restore one owner independently.

## Verification scope

Release tests passed 1,375 cases in 140 files. TypeScript, production build and targeted ESLint passed. Full lint failed with 56 errors and 15 warnings in unchanged files. No rules were disabled. Fourteen standalone horizontal fixtures passed, including planning, routing, routing mutations, grants, imports, scheduling, claims, insights and retention. Both real PostgreSQL FDW and online suites passed at 294,510 synthetic contacts, 81,370 recipients and 368,331 inquiry events. Each exercised a 101-contact transfer and resync. Additional tests covered invalid epochs, active imports, duplicate planning, destination capacity, actual synthetic backend termination, peer unavailability, partial copy rejection, changed readback, remote-only commit, delayed retirement, repeat reconciliation and reverse movement with generated identity values. Backup tests rejected missing, incomplete, truncated and modified files.

The synthetic tests exercise failure boundaries, not every network failure timing, provider storage exhaustion, browser workflow or concurrent webhook interleaving. No production threshold was changed. No live transfer has been forced. A real threshold-triggered publication and reconciliation remain unobserved.

## Files

The release uses database/horizontal/online-{owner,peer,plan,read,pins,claims,transfer,metrics,job}.sql, terminal-{owner,coordinator}.sql and scripts/horizontal/{online-sql,terminal-sql}.mjs. Existing owner-status.sql and inquiry-maintenance.sql were inspected as historical baselines. Operational tooling includes backup-pair, restore-pair, audit-owners, rehearse-online, test-backup, test-online, test-online-cases, test-online-plan, volume-fixture and scripts/shards.mjs. Application changes are src/app/admin/ShardStatus.tsx and src/app/api/admin/shards/route.ts and route.test.ts. The operating guide is docs/horizontal-owners.md. Pre-existing worktree changes were retained.
