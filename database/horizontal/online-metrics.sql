-- Both owners. Count locally every four hours. Only scalars cross the link.
CREATE VIEW horizontal.owner_metrics AS
SELECT (SELECT count(*) FROM horizontal.contacts) contacts,
    (SELECT count(*) FROM horizontal.campaign_recipients) recipients,
    coalesce(sum(pg_indexes_size(relid)),0)::bigint index_bytes,
    coalesce(sum(n_dead_tup),0)::bigint dead,
    (SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND state='active') active
FROM pg_stat_user_tables WHERE schemaname='horizontal';
REVOKE ALL ON horizontal.owner_metrics FROM PUBLIC,anon,authenticated,service_role;

-- DB2 ONLY
GRANT SELECT ON horizontal.owner_metrics TO tokko_horizontal_link;

-- COORDINATOR ONLY
IMPORT FOREIGN SCHEMA horizontal LIMIT TO (owner_metrics) FROM SERVER tokko_horizontal_store INTO horizontal_peer;
CREATE TABLE horizontal.samples(
    measured timestamptz PRIMARY KEY, main bigint NOT NULL, peer bigint NOT NULL,
    primary_contacts bigint NOT NULL, db2_contacts bigint NOT NULL,
    primary_recipients bigint NOT NULL, db2_recipients bigint NOT NULL,
    primary_index bigint, db2_index bigint, primary_dead bigint, db2_dead bigint,
    busy boolean NOT NULL
);
ALTER TABLE horizontal.online_control ADD COLUMN verified_backup timestamptz;
REVOKE ALL ON horizontal.samples,horizontal_peer.owner_metrics FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION horizontal.sample_owners() RETURNS boolean
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
    PERFORM FROM horizontal.online_control WHERE singleton AND NOT pending FOR SHARE NOWAIT;
    IF NOT FOUND OR NOT EXISTS(SELECT FROM horizontal.capacity WHERE peer_bytes IS NOT NULL)
        OR horizontal.online_exclusion()<>-1 THEN RETURN false; END IF;
    INSERT INTO horizontal.samples
    SELECT clock_timestamp(),pg_database_size(current_database()),meter.bytes,
        a.contacts,b.contacts,a.recipients,b.recipients,a.index_bytes,b.index_bytes,a.dead,b.dead,
        (a.active>=8 OR b.active>=8)
    FROM horizontal.owner_metrics a CROSS JOIN horizontal_peer.owner_metrics b
        CROSS JOIN horizontal_peer.storage_meter meter;
    IF NOT FOUND THEN RETURN false; END IF;
    DELETE FROM horizontal.samples WHERE measured<now()-interval '30 days';
    RETURN true;
END $$;
REVOKE ALL ON FUNCTION horizontal.sample_owners() FROM PUBLIC,anon,authenticated,service_role;

-- Preserve the deployed JSON keys. Never return a ticket, error text, Page ID or command.
CREATE OR REPLACE FUNCTION public.tokko_capacity_status() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE c horizontal.online_control; sample horizontal.samples; task record; maintenance record;
    last_internal text; balance jsonb; capacity_job record;
BEGIN
    SELECT * INTO STRICT c FROM horizontal.online_control WHERE singleton;
    SELECT * INTO sample FROM horizontal.samples ORDER BY measured DESC LIMIT 1;
    SELECT active AND schedule='22 */4 * * *' AND command IN
        ('CALL horizontal.online_tick()','SELECT horizontal.check_capacity()') monitored,
        active AND schedule='22 */4 * * *' AND command='CALL horizontal.online_tick()' scheduled,jobid
        INTO STRICT task FROM cron.job WHERE jobname='tokko-owner-capacity';
    SELECT status,start_time INTO capacity_job FROM cron.job_run_details WHERE jobid=task.jobid ORDER BY runid DESC LIMIT 1;
    SELECT d.status,d.start_time,d.end_time INTO maintenance FROM cron.job j JOIN cron.job_run_details d USING(jobid)
        WHERE j.jobname='tokko-database-maintenance' ORDER BY d.runid DESC LIMIT 1;
    SELECT status INTO last_internal FROM app_private.database_maintenance_runs
        WHERE started_at BETWEEN maintenance.start_time AND maintenance.end_time ORDER BY started_at DESC LIMIT 1;
    SELECT jsonb_build_object('primary',count(*) FILTER(WHERE node='primary' AND state='ready'),
        'db2',count(*) FILTER(WHERE node='db2' AND state='ready'),'scheduled',task.scheduled,
        'enabled',c.enabled,'pending',c.pending,'outcome',c.outcome) INTO balance FROM horizontal.owners;
    RETURN (SELECT jsonb_build_object('checkedAt',checked_at,'flags',flags,'recommendation',recommendation,
        'primaryBytes',primary_bytes,'db2Bytes',peer_bytes,'balance',balance,
        'operations',jsonb_build_object('monitoring',task.monitored,'backup',c.verified_backup,
          'lastMove',(SELECT max(reconciled_at) FROM horizontal.online_history),
          'sampled',sample.measured,'primaryContacts',sample.primary_contacts,'db2Contacts',sample.db2_contacts,
          'primaryRecipients',sample.primary_recipients,'db2Recipients',sample.db2_recipients,
          'scheduler',capacity_job.status,'maintenanceAt',maintenance.start_time,
          'maintenance',CASE WHEN maintenance.status='succeeded' THEN coalesce(last_internal,'unknown')
            ELSE maintenance.status END,
          'duration',round(extract(epoch FROM maintenance.end_time-maintenance.start_time))))
        FROM horizontal.capacity WHERE singleton);
END $$;
REVOKE ALL ON FUNCTION public.tokko_capacity_status() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tokko_capacity_status() TO service_role;
