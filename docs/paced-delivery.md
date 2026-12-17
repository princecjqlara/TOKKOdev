# Hosted delivery during rate-limit recovery

The scheduled Vercel handler still authenticates the scheduler and discovers work in the TOKKO database. An immediate campaign with at least three Page rate-limit strikes can continue in the Supabase function `tokko-paced-v1`. Only active, materialized, single-part non-AI campaigns with background delivery enabled qualify. Browser requests, scheduled or recurring campaigns, loops and best-time sends stay on the original path. No extra wait is added to either path. The provider, shared quotas and the existing normal scheduler still govern delivery.

Vercel signs the exact campaign ID, saved revision, operation, destination and timestamp. No Page token, recipient or message crosses this boundary. The receiving worker validates the HMAC against the project's private keys and allows 30 seconds of clock skew. It reads the current campaign from the same primary project and verifies the revision and eligibility again. The normal atomic Page lease, activation check, Stop checks, recipient claims and receipt writes remain authoritative. A lost acknowledgement leaves discovery to the scheduler. A rejected handoff falls back to the original worker.

The worker tries up to 64 recipients with a 70-second processing budget, including existing reserves. The normal continuation call follows lease release. No additional scheduler or SQL changes are needed. Check both providers' usage. Work moved to the primary project's Edge Functions consumes function invocations and network resources there. [Supabase runtime limits](https://supabase.com/docs/guides/functions/limits) still apply.

## Release and rollback

Run the environment checks from the maintained checkout. Run the release tests and type check. Build from the same commit and SDK lockfile as the Vercel release. The three worker entrypoints live in the ignored staging directory. They run the same code with separate endpoint signatures. Only an explicit 409 from the expected worker permits dispatch to the next one. This handles overlapping Pages and isolates nearing retirement. All attempts share one five-second deadline. The gateway JWT check is replaced by the mandatory signed request check in this handler. Never deploy an unsigned implementation.

```powershell
node scripts/build-paced-worker.mjs
supabase functions deploy tokko-paced-v1 tokko-paced-b-v1 tokko-paced-c-v1 --remote=ucirfbweulbvjxmvtiox --use-api --workdir .vercel/edge --no-verify-jwt
```

For verification use only the GET operation. Unsigned requests must return 401. A signed health request from `paceHeaders(key)` reads zero campaign records and returns 204. Never use a delivery POST to test. Verify normal scheduler activity, receipt counts, Page leases and function errors. When changing the sender, deploy a compatible worker before the application. Version the endpoint for incompatible changes.

To use Vercel alone set the server-only `TOKKO_PACED_WORKER_DISABLED=true` in the maintained configuration and redeploy, or restore the previous release. Allow already accepted work to finish. Leave saved recipient status, cooldowns and leases unchanged. The previous release includes a recovery delay.
