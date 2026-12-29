-- Coordinator only. This release can precede the optional online mover.
-- Keep the existing service-only RPC and leave customer tables untouched.
SET LOCAL lock_timeout='1s';
DO $guard$
BEGIN
    IF (SELECT max(version) FROM horizontal.routing_migrations) IS DISTINCT FROM '20261229_007'
       OR NOT horizontal.assert_layout()
       OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc
           WHERE oid='public.tokko_capacity_status()'::regprocedure)
           IS DISTINCT FROM '1618ce636f0a6f906bc0c9c113751e7f'
    THEN RAISE EXCEPTION 'Unexpected capacity monitor baseline'; END IF;

    -- Routed deletes need an owner lookup and remote acknowledgement per
    -- row. The old 50,000-row limit can exhaust the entire hourly timeout.
    -- Keep all existing retention periods and smaller operator limits.
    UPDATE app_private.database_maintenance_config
       SET delete_batch_size=least(delete_batch_size,128) WHERE id=1;
    IF NOT FOUND THEN RAISE EXCEPTION 'Missing maintenance configuration'; END IF;
END $guard$;

CREATE OR REPLACE FUNCTION public.tokko_capacity_status() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $status$
DECLARE
    running boolean:=false;
    waiting boolean:=false;
    result text:='disabled';
    balance jsonb;
BEGIN
    IF to_regclass('horizontal.online_control') IS NOT NULL THEN
        SELECT enabled,pending,outcome INTO STRICT running,waiting,result
        FROM horizontal.online_control WHERE singleton;
    END IF;
    SELECT jsonb_build_object(
        'primary',count(*) FILTER(WHERE node='primary' AND state='ready'),
        'db2',count(*) FILTER(WHERE node='db2' AND state='ready'),
        'scheduled',EXISTS(SELECT FROM cron.job WHERE jobname='tokko-owner-capacity'
            AND active AND command='CALL horizontal.online_tick()' AND schedule='22 */4 * * *'),
        'enabled',running,'pending',waiting,'outcome',result)
    INTO balance FROM horizontal.owners;
    RETURN (SELECT jsonb_build_object('checkedAt',checked_at,'flags',flags,'recommendation',recommendation,
        'primaryBytes',primary_bytes,'db2Bytes',peer_bytes,'balance',balance)
        FROM horizontal.capacity WHERE singleton);
END $status$;
REVOKE ALL ON FUNCTION public.tokko_capacity_status() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tokko_capacity_status() TO service_role;
INSERT INTO horizontal.routing_migrations(version) VALUES('20261229_008');
