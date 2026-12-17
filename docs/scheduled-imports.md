# Scheduled contact imports

The existing database scheduler calls the authenticated Vercel sync route. The route signs a short-lived POST to `tokko-import-v1` in the primary project. The request contains no Page identifier, Facebook credential, conversation data or user selection. The worker claims one eligible slice through the existing database function and saves the contacts and cursor together. Campaign leases and Page cooldowns remain authoritative. Manual imports use the authenticated Page route and check membership on each continuation.

The Edge Function verifies the operation, destination and timestamp with HMAC. A signed GET reads zero rows to check schema access. An unsigned request returns 401. A recognized acceptance returns 202 before completion. Check worker completion logs, import checkpoints and tag failures as well as the scheduler response. A busy or unavailable worker can fall back to Vercel. After an ambiguous response, the next scheduled check uses the saved state.

## Release

Follow the environment checks in [environment.md](environment.md). Build the worker from the same commit and lockfile as the application. Only deploy the import function when releasing this path.

```powershell
node scripts/build-paced-worker.mjs --imports
supabase functions deploy tokko-import-v1 --remote=ucirfbweulbvjxmvtiox --use-api --workdir .vercel/edge --no-verify-jwt
```

Use GET with `importHeaders(key, 'GET')` from the protected environment to verify a 204 response and the worker name. Observe the next normal scheduled import to check the saved count. To revert, restore the previous Vercel release or set the server-only `TOKKO_IMPORT_WORKER_DISABLED=true` and redeploy. Allow accepted slices to finish without resetting leases or cursors.
