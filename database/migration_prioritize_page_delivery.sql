-- Give the sender first access to a recovering Page. Manual imports and scans
-- keep their existing checks. Do not move the retry time or update any queue.
BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='10s';
DO $upgrade$
DECLARE
    f record;
    definition text;
    fingerprint text;
    availability text := '(p.campaign_delivery_lease_until IS NULL OR p.campaign_delivery_lease_until <= now())
      AND (p.campaign_delivery_cooldown_until IS NULL OR p.campaign_delivery_cooldown_until <= now()-interval ''2 minutes''
        OR NOT EXISTS (SELECT FROM public.campaigns c WHERE c.page_id=p.id AND c.status=''sending''
            AND c.background_delivery_enabled AND NOT c.is_loop AND c.scheduled_at IS NULL))';
BEGIN
    IF (SELECT max(version) FROM app_private.schema_migrations) IS DISTINCT FROM '20261214_008' THEN
        RAISE EXCEPTION 'Unexpected migration ledger';
    END IF;
    FOR f IN SELECT * FROM (VALUES
        ('app_private.tag_scan_due(public.pages)','8e022424a2492b6577aa6c70a1a86518',
            '(p.campaign_delivery_lease_until IS NULL OR p.campaign_delivery_lease_until <= now())', availability),
        ('public.claim_contact_import(uuid,uuid)','cac64199857d633058423d2ae07a31d0',
            'AND (p.campaign_delivery_cooldown_until IS NULL',
            'AND (p_page_id IS NOT NULL OR (' || availability || ')) AND (p.campaign_delivery_cooldown_until IS NULL'),
        ('app_private.tokko_saved_data_workers()','5fb00108ad69f9a03f1587f9a5f3923e',
            'AND (p.campaign_delivery_cooldown_until IS NULL',
            'AND ' || availability || ' AND (p.campaign_delivery_cooldown_until IS NULL')
    ) AS expected(signature, fingerprint, old_text, new_text)
    LOOP
        SELECT pg_get_functiondef(oid), md5(replace(prosrc,chr(13),'')) INTO STRICT definition,fingerprint
        FROM pg_proc WHERE oid=f.signature::regprocedure;
        IF fingerprint <> f.fingerprint OR cardinality(string_to_array(definition,f.old_text)) <> 2 THEN
            RAISE EXCEPTION 'Unexpected worker function %', f.signature;
        END IF;
        EXECUTE replace(definition,f.old_text,f.new_text);
    END LOOP;
END;
$upgrade$;
INSERT INTO app_private.schema_migrations(version,description)
VALUES ('20261214_009','Give campaign delivery priority during leases and the first two minutes of Page recovery');
COMMIT;
