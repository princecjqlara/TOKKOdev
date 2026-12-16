# Reviewing recent delivery failures

In Campaigns and Contacts, the review option starts checked for a new immediate Select All message. Manually selected IDs, manual batches, AI messages in Campaigns, loops, scheduled sends, active campaigns and existing drafts keep their original audience rules.

When matching contacts were unavailable in the last 24 hours on this Page, the operator can confirm the count to skip them. Cancel returns to the form. Unchecking review includes those contacts under the usual selection rules. A newer inbound or interaction timestamp makes a contact eligible again. Only the recipient_unavailable diagnostic is considered. Other delivery failures and provider cooldowns keep their normal behavior.

The first request returns a count without creating a draft if there are matches. The second request checks the current audience again. If a different positive count is found, the operator must review again. The confirmation covers the count, not a frozen list of IDs. A zero count uses the entire eligible selection. An empty result after exclusions rolls back the draft. The client never repeats a request automatically after a network failure or duplicate warning.

## Import work

The service-only import call saves the existing leased checkpoint and returns contact IDs and inbound timestamps for up to 100 nonempty message histories from that Page. The tagger shares this result within one invocation and looks up any missing contacts using its existing bounded query. Empty histories skip tag work. Normal receipt, cursor, tag and inquiry rules remain in effect. Compare import gateway requests per completed slice during normal scheduled work.

## Release and recovery

Run the environment checks in [environment.md](environment.md). Run `npm run test:release`, `npm run build` and `node scripts/verify-review-bulk-and-import.mjs`. The SQL test uses the same local PGlite package as the background worker tests. Set TOKKO_TEST_TOOLS to its package.json if it is installed outside the checkout.

Before deploying the app, verify the ledger on Supabase project `ucirfbweulbvjxmvtiox`. When 20261216_001 is missing and the baseline matches, back up the relevant definitions, grants and ledger, then test `database/migration_review_bulk_and_import.sql` with its final commit replaced by rollback. Verify no business-table writes, service-only grants and a restored ledger. Apply the migration once. Verify the schema cache recognizes both new public functions before deployment. Check normal scheduled imports and routine usage without invoking a sender.

Roll back the app first. The original functions remain available. To reverse the migration after new callers have drained, drop only the three new functions in dependency order, public.tokko_review_bulk_campaign, public.tokko_finish_import_with_contacts and app_private.tokko_bulk_contacts. Reconcile only ledger version 20261216_001 in the same transaction and reload the schema cache. Preserve all campaigns, recipients, leases and history.
