-- Group future messages into fewer buckets per Page, source and hour.
-- Keep the original message_bucket function for existing blocks. The reader
-- must accept both layouts for as long as either layout is present.
BEGIN;
SET LOCAL lock_timeout='750ms';
SET LOCAL statement_timeout='5s';
DO $guard$
BEGIN
    IF NOT EXISTS (SELECT FROM app_private.schema_migrations WHERE version='20261214_002')
       OR EXISTS (SELECT FROM app_private.schema_migrations WHERE version='20261214_007')
       OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc
           WHERE oid='app_private.pack_campaign_messages(integer)'::regprocedure)
           IS DISTINCT FROM '5f7f467019f5aada97602f60a3e21fc1'
       OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc
           WHERE oid='app_private.campaign_message(uuid,text,uuid)'::regprocedure)
           IS DISTINCT FROM '7a77d7f41c467960e747691a51623fab'
    THEN RAISE EXCEPTION 'Review installed campaign packing and lookup functions';
    END IF;
END;
$guard$;

CREATE OR REPLACE FUNCTION app_private.campaign_message(p_page uuid,p_mid text,p_contact uuid)
RETURNS SETOF app_private.campaign_message_blocks
LANGUAGE plpgsql STABLE ROWS 1 SET search_path=pg_catalog,app_private AS $$
DECLARE
    k uuid := app_private.message_key(p_mid);
    ck uuid := app_private.message_key(p_contact::text || ':' || p_mid);
    original smallint := app_private.message_bucket(k);
    dense smallint := original % 16;
BEGIN
    RETURN QUERY SELECT b.* FROM app_private.campaign_message_blocks b
    WHERE b.page_id=p_page AND b.bucket IN (original,dense)
      AND k=ANY(b.message_keys)
      AND (p_contact IS NULL OR b.contact_keys[array_position(b.message_keys,k)]=ck)
    ORDER BY b.latest_created_at DESC,b.id DESC LIMIT 1;
END;
$$;

-- Patch only the partition key and its projected value. Preserve the existing
-- locked batch, paired fingerprints, hour boundary, expiry and 40-entry cap.
DO $packing$
DECLARE
    definition text := pg_get_functiondef('app_private.pack_campaign_messages(integer)'::regprocedure);
    key_sql text := 'app_private.message_bucket(k)';
BEGIN
    IF array_length(string_to_array(definition,key_sql),1) <> 3 THEN
        RAISE EXCEPTION 'Expected both packing bucket expressions';
    END IF;
    EXECUTE replace(definition,key_sql,'(app_private.message_bucket(k) % 16)::smallint');
END;
$packing$;
INSERT INTO app_private.schema_migrations(version,description)
VALUES ('20261214_007','Store future campaign attribution in denser hourly blocks with dual lookup');
COMMIT;
