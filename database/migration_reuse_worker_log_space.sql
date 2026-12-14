-- No changes to existing jobs, job history retention, or HTTP response TTL.
-- VACUUM must be a standalone command outside the hourly cleanup transaction.
BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='3s';
DO $guard$
BEGIN
    IF NOT EXISTS (SELECT FROM app_private.schema_migrations WHERE version='20261214_004')
       OR EXISTS (SELECT FROM app_private.schema_migrations WHERE version='20261214_005')
       OR EXISTS (SELECT FROM cron.job WHERE jobname='tokko-worker-log-vacuum')
       OR NOT EXISTS (SELECT FROM cron.job WHERE jobname='tokko-database-maintenance' AND active)
       OR NOT has_table_privilege(current_user,'net._http_response','MAINTAIN')
       OR NOT has_table_privilege(current_user,'cron.job_run_details','MAINTAIN')
    THEN RAISE EXCEPTION 'Review the worker log maintenance baseline and privileges';
    END IF;
END;
$guard$;

-- Keep live responses available to dispatchers. Avoid waiting for DDL or
-- taking a table-exclusive lock to truncate the ends of these small tables.
SELECT cron.schedule('tokko-worker-log-vacuum', '32 1,5,9,13,17,21 * * *',
    'VACUUM (SKIP_LOCKED, TRUNCATE FALSE, INDEX_CLEANUP ON) net._http_response, cron.job_run_details');
INSERT INTO app_private.schema_migrations(version,description)
VALUES ('20261214_005','Recycle space from expired pg_net responses and cron history every four hours');
COMMIT;
