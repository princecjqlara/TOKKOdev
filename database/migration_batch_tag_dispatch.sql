BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='10s';

-- Keep the dispatcher's canonical URL as its backoff key. Only the outgoing
-- healthy tag request carries the number of Pages counted by the scheduler.
DO $migration$
DECLARE
    dispatcher regprocedure := 'app_private.dispatch_tokko_worker(text,integer)'::regprocedure;
    scheduler regprocedure := 'app_private.tokko_messaging_auto_tag()'::regprocedure;
    original text := 'SELECT net.http_get(url:=v_url,timeout_milliseconds:=v_timeout) INTO request_id;';
    batched text := $outgoing$SELECT net.http_get(
      url := CASE WHEN v_url='https://tokkomessenger.vercel.app/api/cron/messaging-auto-tag'
                   AND state.batch_limit>1 AND current_setting('tokko.tag_batch_pages',true) IN ('2','3')
                  THEN v_url || '?pages=' || current_setting('tokko.tag_batch_pages')
                  ELSE v_url END,
      timeout_milliseconds := v_timeout) INTO request_id;$outgoing$;
    definition text := pg_get_functiondef(dispatcher);
BEGIN
    IF (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid=dispatcher) IS DISTINCT FROM '8cb5bd81d4ddeb594e25a089eb131a03'
       OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid=scheduler) IS DISTINCT FROM 'ea64629595f08d93d8d89d0a03745712'
       OR strpos(definition,original)=0 THEN
        RAISE EXCEPTION 'Unexpected scheduled dispatcher baseline';
    END IF;
    EXECUTE replace(definition,original,batched);
END;
$migration$;

CREATE OR REPLACE FUNCTION app_private.tokko_messaging_auto_tag()
RETURNS TABLE(request_id bigint) LANGUAGE plpgsql SECURITY INVOKER
SET search_path=pg_catalog,pg_temp AS $scheduler$
DECLARE
    due_pages integer;
    previous_setting text := current_setting('tokko.tag_batch_pages',true);
BEGIN
    IF NOT app_private.tokko_host_due() THEN RETURN; END IF;
    SELECT count(*) INTO due_pages FROM (
        SELECT page.id
        FROM public.pages page
        WHERE page.messaging_auto_tag_enabled
          AND (page.messaging_auto_tag_attempted_at IS NULL
              OR page.messaging_auto_tag_attempted_at <= NOW() - INTERVAL '5 minutes')
          AND (page.messaging_auto_tag_lease_until IS NULL OR page.messaging_auto_tag_lease_until <= NOW())
          AND (page.campaign_delivery_cooldown_until IS NULL OR page.campaign_delivery_cooldown_until <= NOW())
          AND NOT EXISTS (
              SELECT 1 FROM app_private.campaign_page_quota_keys(page.id) key
              JOIN app_private.campaign_shared_quota_cooldowns quota
                ON quota.scope = key.scope AND quota.quota_key = key.quota_key
              WHERE quota.retry_at > NOW()
          )
          AND EXISTS (
              SELECT 1 FROM public.contacts contact WHERE contact.page_id = page.id
                AND contact.last_inbound_at >= NOW() - INTERVAL '7 days'
                AND contact.last_inbound_at <= NOW()
          )
        ORDER BY page.messaging_auto_tag_attempted_at NULLS FIRST, page.id
        LIMIT 3
    ) due;
    IF due_pages=0 THEN RETURN; END IF;
    -- During shared-host recovery the next eligible job is a single probe.
    IF EXISTS (SELECT FROM app_private.tokko_host_recovery WHERE retry_at IS NOT NULL) THEN
        due_pages := 1;
    END IF;
    PERFORM set_config('tokko.tag_batch_pages',due_pages::text,true);
    RETURN QUERY SELECT * FROM app_private.dispatch_tokko_worker_if_available(
        'https://tokkomessenger.vercel.app/api/cron/messaging-auto-tag',30000);
    PERFORM set_config('tokko.tag_batch_pages',coalesce(previous_setting,''),true);
END;
$scheduler$;

INSERT INTO app_private.schema_migrations(version,description)
VALUES ('20261213_003','Dispatch up to three eligible tag Pages in one bounded worker invocation');
COMMIT;
