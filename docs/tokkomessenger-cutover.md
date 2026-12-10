# TOKKO domain cutover

The new Vercel project is `tokko-messenger/tokkomessenger`. Release `6cdd662` was deployed at https://tokkomessenger.vercel.app on 8 December 2026 PHT, using Supabase project `ucirfbweulbvjxmvtiox`. The production build passed 1,145 tests. The public login page, session endpoint, Facebook provider callback, webhook challenge and anonymous Page access control were verified.

| Integration | Target setting |
| --- | --- |
| Vercel production and NextAuth | Attach and verify the hostname on the existing project. Set production `NEXTAUTH_URL` to the target origin. Verify the Facebook provider advertises the new callback using the providers endpoint. |
| Facebook Login | Add `https://tokkomessenger.vercel.app/api/auth/callback/facebook` to valid OAuth redirect URIs and configure the app domain and website origin. Verify sign-in, session, return navigation and an authorized Page read. |
| Meta webhooks | Set `FACEBOOK_WEBHOOK_URL` to `https://tokkomessenger.vercel.app/api/facebook/webhook`. Verify a challenge after checking hostname ownership. The last Meta read showed Page, permissions and user subscriptions on the old hostname. Preserve their fields and versions when updating them. Read back all callbacks. |
| Supabase workers | Snapshot current definitions and configuration privately. Inspect the migration ledger. Move the origin inside the installed campaign, auto-tag and saved-data scheduler functions, dispatch allowlist, singleton worker URL and existing dispatch-state URL keys. Verify exact replacements, rollback preflight and normal scheduled runs. Preserve gates, backoff, leases and active flags. Migration `20261208_001` was applied with a private backup and rollback preflight using `scripts/switch-tokkomessenger-workers.mjs`. |
| cron-job.org | Inspect the actual account jobs first. Change the hostname in existing URLs in place, preserving each job’s schedule and enabled state. Documented paths are `/api/cron/follow-up-automations` and `/api/cron/campaign-loop` every minute, and `/api/cron/sync` every 30 minutes. Check for optional campaign or account jobs pointing at the old hostname. Verify through scheduled execution history. |
| Release and recovery | Align production-origin metadata, environment templates, active provisioning scripts and current deployment docs. Preserve historical migration files and receipts. Run environment checks before and after deployment. Keep a private snapshot of previous settings for rollback. |

Before moving callbacks or schedules, confirm the new hostname serves the intended release, passes a read-only health check, and uses the expected database. Use a signed-in read and deployment metadata for verification. Never call a sender to test the switch.

Browser export storage is scoped to the site's origin. Existing local CSVs stay accessible on the old origin when it is available. Users who need a portable copy can download their files there. A hostname change also requires a new sign-in.
