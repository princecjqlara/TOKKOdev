-- Restrict early history cleanup to four high-frequency scheduler jobs.
-- Unsuccessful and unfinished runs continue to use the existing policy.
-- All delivery data, recipient retention and sender logic remain unchanged.
BEGIN;
SET LOCAL lock_timeout='450ms';
SET LOCAL statement_timeout='5s';
DO $patch$
DECLARE original text; anchor text:=$sql$AND end_time < NOW() - config.cron_log_retention;$sql$;
BEGIN
 IF NOT EXISTS(SELECT FROM app_private.schema_migrations WHERE version='20261218_001')
 OR EXISTS(SELECT FROM app_private.schema_migrations WHERE version>='20261219_001')
 OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc
     WHERE oid='app_private.run_database_maintenance()'::regprocedure) IS DISTINCT FROM '81f80c2fd856adbd3b6c2aff028b6d60'
 OR NOT EXISTS(SELECT FROM cron.job WHERE jobname='tokko-database-maintenance' AND active)
 THEN RAISE EXCEPTION 'Review maintenance baseline'; END IF;
 original:=pg_get_functiondef('app_private.run_database_maintenance()'::regprocedure);
 IF array_length(string_to_array(original,anchor),1)<>2 THEN RAISE EXCEPTION 'Cron history condition changed'; END IF;
 EXECUTE replace(original,anchor,$sql$AND (end_time < NOW() - config.cron_log_retention
        OR (status='succeeded' AND end_time < NOW() - INTERVAL '48 hours'
            AND jobid IN (SELECT j.jobid FROM cron.job j WHERE j.jobname IN
            ('tokko-expired-subaccounts','tokko-messaging-auto-tag','tokko-campaign-delivery','tokko-saved-data-workers'))));$sql$);
END $patch$;

-- Reuse churned pages between large sends. Keep all maintenance off the
-- request path and retain scale factors for larger queues.
ALTER TABLE public.outbound_message_events SET (autovacuum_vacuum_threshold=500);
ALTER TABLE public.campaign_recipients SET (autovacuum_vacuum_scale_factor=0.01);
ALTER TABLE public.campaign_delivery_failures SET (autovacuum_vacuum_scale_factor=0.01);
INSERT INTO app_private.schema_migrations(version,description)
VALUES('20261219_001','Keep two days of successful minute job logs and recycle campaign space earlier');
COMMIT;
