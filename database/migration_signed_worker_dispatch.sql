-- Preflight and apply inside a transaction with the derived key bound via
-- set_config('tokko.worker_key', $1, true). Never include credentials in SQL.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';
DO $setup$
DECLARE
    k text := current_setting('tokko.worker_key', true);
BEGIN
    IF (SELECT max(version) FROM app_private.schema_migrations) IS DISTINCT FROM '20261214_007'
       OR k IS NULL OR k !~ '^[0-9a-f]{64}$'
       OR NOT EXISTS (SELECT FROM app_private.campaign_worker_configuration
           WHERE singleton AND worker_url='https://tokkomessenger.vercel.app/api/cron/campaign-scheduled') THEN
        RAISE EXCEPTION 'Unexpected migration, key or campaign dispatch configuration';
    END IF;
    PERFORM vault.create_secret(k, 'tokko_vercel_worker_v1', 'Derived TOKKO scheduler signing key');
END;
$setup$;

CREATE FUNCTION app_private.worker_headers(url text, epoch_seconds bigint) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog AS $body$
DECLARE
    k text;
    payload text;
BEGIN
    IF url IS NULL OR url !~ '^https://tokkomessenger[.]vercel[.]app/api/cron/(campaign-scheduled|sync|exports|messaging-auto-tag([?]pages=[23])?)$'
        OR epoch_seconds IS NULL THEN RAISE EXCEPTION 'Unsupported worker target'; END IF;
    SELECT decrypted_secret INTO STRICT k FROM vault.decrypted_secrets WHERE name='tokko_vercel_worker_v1';
    payload := epoch_seconds::text || ':' || substr(url,length('https://tokkomessenger.vercel.app')+1);
    RETURN jsonb_build_object('X-Tokko-Time',epoch_seconds::text,
      'X-Tokko-Signature',encode(extensions.hmac(payload,k,'sha256'),'hex'));
END;
$body$;
REVOKE ALL ON FUNCTION app_private.worker_headers(text,bigint) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION app_private.signed_worker_get(url text, timeout_milliseconds integer) RETURNS bigint
LANGUAGE sql SET search_path = pg_catalog AS $body$
    SELECT net.http_get(url := $1, timeout_milliseconds := $2,
      headers := app_private.worker_headers($1, floor(extract(epoch FROM clock_timestamp()))::bigint))
$body$;
REVOKE ALL ON FUNCTION app_private.signed_worker_get(text,integer) FROM PUBLIC, anon, authenticated, service_role;

-- A complete scan can rest for 30 minutes unless new inbound activity is
-- visible. Keep the existing cadence for saved checkpoints and retries.
CREATE FUNCTION app_private.tag_scan_due(p public.pages) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog AS $body$
    SELECT (p.campaign_delivery_lease_until IS NULL OR p.campaign_delivery_lease_until <= now())
      AND (p.messaging_auto_tag_checked_at IS NULL
        OR p.messaging_auto_tag_checked_at <= now()-interval '30 minutes'
        OR p.messaging_auto_tag_cursor IS NOT NULL
        OR p.messaging_auto_tag_scan_started_at IS NOT NULL
        OR p.messaging_auto_tag_last_error IS NOT NULL
        OR EXISTS (SELECT FROM app_private.messaging_scan_batches b WHERE b.page_id=p.id)
        OR EXISTS (SELECT FROM public.contacts c WHERE c.page_id=p.id
              AND c.last_inbound_at > p.messaging_auto_tag_checked_at AND c.last_inbound_at <= now()))
$body$;
REVOKE ALL ON FUNCTION app_private.tag_scan_due(public.pages) FROM PUBLIC, anon, authenticated, service_role;

DO $upgrade$
DECLARE
    f record;
    definition text;
    fingerprint text;
BEGIN
    FOR f IN SELECT * FROM (VALUES
        ('app_private.dispatch_tokko_worker(text,integer)', '3317ec064a92d6027936d856d5629690',
            'net.http_get(', 'app_private.signed_worker_get('),
        ('public.request_campaign_delivery_continuation(uuid)', 'ac116222b805b433304160b967308cf9',
            'net.http_get(', 'app_private.signed_worker_get('),
        ('app_private.tokko_messaging_auto_tag()', '8d516911e803417bcf0498371163d6fc',
            'WHERE page.messaging_auto_tag_enabled', 'WHERE page.messaging_auto_tag_enabled AND app_private.tag_scan_due(page)'),
        ('public.claim_messaging_auto_tag_page(uuid,uuid)', 'd3aef7128210da3278fd1512c53a03c3',
            'WHERE p.messaging_auto_tag_enabled', 'WHERE p.messaging_auto_tag_enabled AND (p_page_id IS NOT NULL OR app_private.tag_scan_due(p))')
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
VALUES ('20261214_008','Sign worker requests and defer redundant completed Messenger scans during bulk delivery');
COMMIT;
