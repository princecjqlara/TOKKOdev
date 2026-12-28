-- Alternative to relations.sql on an evacuated legacy installation.
-- Run inside one transaction, with legacy writers and scheduler stopped.
-- Requires a completed detail restore, old contact triggers detached and
-- horizontal_slot backfilled in bounded batches before entering cutover.
-- This is deliberately incompatible with the live profile-split layout.
DO $$
DECLARE name text; src text;
BEGIN
    IF current_setting('tokko.horizontal_quiesced',true) IS DISTINCT FROM 'verified'
        OR NOT EXISTS(SELECT 1 FROM tokko_operator.profile_control WHERE mode='off' AND NOT readers_verified)
        OR EXISTS(SELECT 1 FROM tokko_operator.profile_retired)
        OR EXISTS(SELECT 1 FROM cron.job WHERE active AND jobname IN
            ('tokko-contact-ownership','tokko-db2-directory','tokko-campaign-delivery','tokko-saved-data-workers'))
    THEN RAISE EXCEPTION 'Legacy readers, profiles or workers still active'; END IF;
    FOREACH name IN ARRAY ARRAY['contacts','contact_tags','workflow_automation_states',
        'outbound_message_events','tokko_inquiry_events','campaign_recipients',
        'contact_interaction_hourly_stats','campaign_delivery_failures'] LOOP
        src:=CASE WHEN name='contact_interaction_hourly_stats' THEN 'app_private' ELSE 'public' END;
        EXECUTE format('LOCK TABLE %I.%I IN ACCESS EXCLUSIVE MODE NOWAIT',src,name);
        IF EXISTS(SELECT FROM pg_trigger WHERE tgrelid=format('%I.%I',src,name)::regclass
                  AND NOT tgisinternal AND tgenabled<>'D')
        THEN RAISE EXCEPTION 'Detach legacy triggers before adoption'; END IF;
        EXECUTE format('ALTER TABLE %I.%I SET SCHEMA horizontal',src,name);
        EXECUTE format('REVOKE ALL ON horizontal.%I FROM PUBLIC, anon, authenticated, service_role',name);
    END LOOP;
    IF EXISTS(SELECT FROM horizontal.contacts WHERE profile_version IS NOT NULL OR profile_pending
        OR horizontal_slot IS NULL OR page_id IS NULL OR btrim(psid)=''
        OR horizontal_slot<>horizontal.bucket_for(page_id,psid)
        OR jsonb_typeof(best_contact_hours)='string')
        OR EXISTS(SELECT FROM horizontal.campaign_recipients WHERE
            claim_token IS NOT NULL OR claimed_at IS NOT NULL OR status='processing')
        OR EXISTS(SELECT FROM horizontal.campaign_delivery_failures WHERE diagnostic ? '_tokko')
        OR EXISTS(SELECT FROM horizontal.outbound_message_events WHERE contact_id IS NULL)
        OR EXISTS(SELECT FROM horizontal.contact_tags WHERE contact_id IS NULL)
        OR (SELECT count(*) FROM pg_constraint WHERE confrelid='horizontal.contacts'::regclass
            AND convalidated AND contype='f')<>7
    THEN RAISE EXCEPTION 'Unresolved detail, claim, dependency or identity'; END IF;
END $$;
DROP FUNCTION IF EXISTS horizontal.backfill_slots(uuid);
ALTER TABLE horizontal.contacts RENAME COLUMN horizontal_slot TO bucket;
ALTER TABLE horizontal.contacts DROP COLUMN profile_version, DROP COLUMN profile_pending,
    ALTER COLUMN page_id SET NOT NULL, ALTER COLUMN bucket SET NOT NULL,
    ADD CHECK (bucket=horizontal.bucket_for(page_id,psid) AND psid<>''),
    ADD FOREIGN KEY(bucket) REFERENCES horizontal.buckets(bucket);
ALTER TABLE horizontal.contact_tags ALTER COLUMN contact_id SET NOT NULL;
ALTER TABLE horizontal.outbound_message_events ALTER COLUMN contact_id SET NOT NULL;
