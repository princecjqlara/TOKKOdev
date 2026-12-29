-- Top-level CALL only. Commit the original meter/alert first. No transaction
-- holds bucket locks during inventory, network notification or a later tick.
CREATE PROCEDURE horizontal.online_tick()
LANGUAGE plpgsql AS $$
DECLARE planned boolean:=false; recovery boolean; run_id uuid;
BEGIN
    IF horizontal.check_capacity() IS NULL THEN RETURN; END IF;
    SELECT pending INTO STRICT recovery FROM horizontal.online_control WHERE singleton;
    COMMIT;
    IF recovery THEN
        PERFORM horizontal.online_reconcile();
        RETURN;
    END IF;
    IF NOT horizontal.sample_owners() THEN
        UPDATE horizontal.online_control SET outcome='connectivity' WHERE enabled AND NOT pending;
        RETURN;
    END IF;
    COMMIT;
    planned:=horizontal.online_prepare();
    IF NOT planned THEN RETURN; END IF;
    SELECT ticket INTO STRICT run_id FROM horizontal.online_control WHERE singleton;
    COMMIT;
    LOOP
        PERFORM FROM horizontal.online_control WHERE singleton AND ticket=run_id AND pending
            AND published IS NULL FOR UPDATE NOWAIT;
        IF NOT FOUND THEN RETURN; END IF;
        planned:=false;
        BEGIN
            PERFORM horizontal.online_publish();
        EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
            planned:=horizontal.online_next();
            SELECT ticket INTO STRICT run_id FROM horizontal.online_control WHERE singleton;
        END;
        COMMIT;
        EXIT WHEN NOT planned;
    END LOOP;
    IF EXISTS(SELECT FROM horizontal.online_control WHERE pending AND ticket=run_id) THEN
        PERFORM horizontal.online_reconcile();
    END IF;
END $$;
REVOKE ALL ON PROCEDURE horizontal.online_tick() FROM PUBLIC,anon,authenticated,service_role;
DO $$
DECLARE task bigint;
BEGIN
    SELECT jobid INTO STRICT task FROM cron.job WHERE jobname='tokko-owner-capacity'
        AND schedule='22 */4 * * *' AND command='SELECT horizontal.check_capacity()';
    PERFORM cron.alter_job(task,command:='CALL horizontal.online_tick()');
END $$;
