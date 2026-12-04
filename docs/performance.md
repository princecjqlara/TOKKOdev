# Performance architecture

The December 2026 upgrade reduces repeated database writes, worker requests
during outages, export storage and simultaneous dashboard requests. Existing
features, message history, saved recipients, manual Stops, cooldowns and leases
are retained.

```mermaid
flowchart LR
    Schedule[Minute scheduler] --> Due[Existing eligibility rules]
    Due --> Backoff[Failure backoff and recovery probe]
    Backoff --> Worker[Bounded worker]
    Worker --> Claims[Atomic claims, leases and quotas]
    Claims --> Ingest[Batch lookup and changed-data writes]
    Webhook[Signed message webhook] --> Ingest
    Browser[Dashboard and layout] --> Shared[Shared concurrent read]
    Shared --> Access[Fresh API access checks]
    Access --> Data[(Supabase)]
    Ingest --> Data
    Worker --> Export[Lossless compressed export chunks]
    Export --> Download[Authorized streaming CSV download]
```

## Ingestion

`migration_efficient_ingestion.sql` skips contact updates when their persisted
name and interaction timestamps would be unchanged. Import progress still counts
every examined contact, so a repeated or unchanged batch advances its durable
cursor normally. Newer inbound times and learned contact-hour data are preserved.

Inquiry events retain their source IDs, attribution, provider-time corrections,
New/Returning classification and exact invalid/historical counters. Retrying an
unchanged event no longer rewrites it. Receipt freshness for duplicate-only
batches is updated at most once a minute; new or changed evidence updates it
immediately. Unchanged attribution upserts also skip the redundant insight
trigger work.

`migration_outbound_insight_completion.sql` also retains capture when an earlier
outbound attribution row gains its contact or other insight-relevant metadata.

The importer resolves optional tag-work contacts in Page-scoped batches of 100.
Inquiry capture and tagging reuse those contacts for that invocation only.
Failed lookups remain retryable; successful imports retain their checkpoints
even when optional tagging is unavailable.

## Worker recovery

`migration_worker_dispatch_backoff.sql` wraps only the HTTP call in each existing
campaign, auto-tag and saved-data cron command. It retains that installed
command's conditions, cadence and enabled state rather than reinstalling an
older queue migration. The normal four minute jobs and hourly maintenance still
produce 5,784 scheduled database checks per full day.

Each endpoint records its latest dispatch and consumes the response on a later
normal tick. Pending requests do not overlap across ticks. Successful tagging
retains the existing three-request batch. Unknown or recovering endpoints get
one probe first. HTTP/network failures back off exponentially, capped at fifteen
minutes; authentication, disabled-deployment and missing-route errors begin with
a five-minute delay. Success restores the normal cadence. Leases and provider
cooldowns remain the authority for actual processing.

With endpoint-only backoff, two failing endpoints produce about 192 HTTP probes per day, versus
the observed 5,760 daily requests before this change. Initial attempts and the
ramp into backoff add requests. This controls database-originated requests;
external scheduler calls are outside this mechanism. A restored endpoint can
take up to fifteen minutes to be probed automatically.

Read `app_private.worker_dispatch_state` and aggregate `net._http_response`
statuses to verify recovery. A successful cron SQL result or an HTTP acceptance
does not by itself prove message delivery. Observe normal scheduled runs; never
invoke a sender to test configuration.

Migration `20261204_006` adds a shared recovery check for a Vercel 402 that
carries the `DEPLOYMENT_DISABLED` header. The first such response starts a
five-minute wait. If the deployment stays disabled, the wait increases to ten
and then fifteen minutes. Campaign, auto-tag, and saved-data schedules skip
their eligibility scans during this wait. When it expires, the next eligible
worker whose own cooldown permits dispatch makes one request for the group.
Another response or a missing-response timeout returns control to the existing
endpoint rules. With eligible work throughout a prolonged disabled deployment,
this projects to about 96 database-originated requests per day at the cap.
External cron calls have their own schedule. Local expiry and maintenance jobs
continue during hosting outages.

At 14:25 PHT on 4 December, all 282 recorded executions of the three modified
schedules had succeeded since installation. Supabase recorded three HTTP
responses in the preceding hour, each marked `DEPLOYMENT_DISABLED`. The shared
retry interval had reached fifteen minutes. These are scheduler and HTTP
observations. Delivery and healthy-path latency still require an enabled deployment.

The local regression command is `node scripts/verify-shared-host-recovery.mjs`.
The installer `scripts/configure-shared-host-recovery.mjs` takes `--preflight`
or `--apply` with `--expected-project ucirfbweulbvjxmvtiox`. It checks the
installed job definitions, tests their closed-gate plans using a throwing HTTP
substitute, and verifies the private rollback script before commit.

The next application deployment is configured to run Vercel functions in Tokyo
(`hnd1`), the region of the production Supabase pooler. Cron paths also bypass
the pass-through middleware. Production request timing and hosting usage for
these changes can be measured once Vercel deployment access is restored.

## Storage and downloads

`migration_compact_outbound_indexes.sql` removes the redundant `(page_id,
message_id)` index only after verifying the valid global unique message-ID
index. The Page predicate still applies to message lookups. The Page/time index,
primary key, unique constraint and every stored message remain. Production
preflight verified the surviving indexed access path; the redundant index was
162,037,760 bytes.

New export chunks use asynchronous gzip at level 3 when it saves bytes. Small
or incompressible chunks remain plain CSV. Detection uses the stored bytes,
allowing existing, new and resumed exports to mix both formats. Downloading
streams decoded bytes as the same CSV filename with the same access checks.
Chunks retain their 45 MiB decoded limit; cancellation stops further reads.
No customer text, identifiers, images or message history are shortened or removed.
Compression ratios depend on the actual contents; synthetic CSV checks are not
a production storage forecast.

Concurrent dashboard/layout Page lookups share one in-flight request per signed-in
user. Results are not cached after completion. Consumers cancel independently;
the transport is aborted once every consumer leaves. Membership checks retain
their separate fresh authorization path.

## Validation and release

```powershell
npm run env:check
npm run test:release
npm run test:insights-sql
npm run test:performance:sql
npx tsc --noEmit
npm run build
node --env-file=.env.local scripts/configure-performance-upgrade.mjs --preflight --expected-project ucirfbweulbvjxmvtiox
node --env-file=.env.local scripts/configure-performance-upgrade.mjs --apply --expected-project ucirfbweulbvjxmvtiox
npm run env:check:vercel
```

The local SQL checks use the existing disposable PGlite installation under the
ignored `outputs/campaign-scale-tools` directory. They stub all HTTP dispatches.
The production installer verifies the ledger and function baselines, saves
private schema definitions and a rollback script, applies only missing compatible
migrations, checks indexed lookup and protected campaign/lease fingerprints,
then rolls back and verifies restoration before applying. It never invokes a
worker or exports raw customer rows. Backups and receipts stay under `.vercel`.

Application compression and dashboard changes require a new Vercel deployment.
The database changes remain compatible with the previously deployed application.

Verified on 4 December 2026: all 1,128 application tests and 240 local SQL checks
passed; the optimized production build and standalone TypeScript validation passed; lint reported zero errors and
13 existing warnings. The two production applications of missing migrations
passed 39 and 40 checks, including rollback verification. Normal scheduled runs
detected HTTP 402, skipped HTTP calls during cooldown, and made later bounded
probes without changing customer queues. Database size fell from approximately
1.19 GB to 1.03 GB. Vercel's environment preflight returned HTTP 403, so the
application changes could not be published from this session.
