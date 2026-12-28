-- Operator-controlled transition. Run inside a transaction after the release
-- checks in docs/sharding.md. Values come from transaction-local settings.
DO $$
DECLARE desired text:=current_setting('tokko.profile_mode',true);
    job_id bigint; before_mode text; already_verified boolean;
BEGIN
    IF desired IS NULL OR desired NOT IN ('split','pause','restore','off')
       OR NOT pg_try_advisory_xact_lock(hashtextextended('tokko.shards.auto',0))
       OR NOT EXISTS(SELECT FROM app_private.schema_migrations WHERE version='20261228_004')
    THEN RAISE EXCEPTION 'Check profile mode, ledger or operator lock'; END IF;
    SELECT jobid INTO STRICT job_id FROM cron.job WHERE jobname='tokko-contact-ownership'
        AND command='SELECT tokko_operator.move_profiles(250)';
    SELECT mode,readers_verified INTO STRICT before_mode,already_verified
        FROM tokko_operator.profile_control FOR UPDATE;
    IF desired='pause' THEN
        PERFORM cron.alter_job(job_id,active:=false);
        RETURN;
    END IF;
    IF desired='off' AND EXISTS(SELECT FROM public.contacts WHERE profile_version IS NOT NULL)
    THEN RAISE EXCEPTION 'Restore remote profiles before turning off readers'; END IF;
    IF desired='split' THEN
        IF current_setting('tokko.profile_readers_verified',true) IS DISTINCT FROM 'ucirfbweulbvjxmvtiox'
           OR current_setting('tokko.profile_backups_verified',true) IS DISTINCT FROM 'both'
           OR NOT EXISTS(SELECT FROM app_private.shard_progress WHERE mode='directory' AND indexing)
           OR NOT EXISTS(SELECT FROM cron.job WHERE jobname='tokko-db2-directory' AND active)
           OR EXISTS(SELECT FROM public.contacts WHERE jsonb_typeof(best_contact_hours)='string')
           OR NOT EXISTS(SELECT FROM tokko_operator.state s JOIN app_private.shard_registry r
                ON s.project=r.project AND r.node='db2' JOIN pg_foreign_server f
                ON f.srvname='tokko_profile_store' AND ('host=db.'||r.project||'.supabase.co')=ANY(f.srvoptions)
                WHERE 'sslmode=verify-full'=ANY(f.srvoptions) AND s.last_ok>now()-interval '13 hours'
                AND s.failures=0 AND s.store_bytes<400000000)
        THEN RAISE EXCEPTION 'Readers, backups, directory or DB2 not ready'; END IF;
        PERFORM 1 FROM tokko_operator.remote_profiles LIMIT 1;
    ELSIF desired='restore' AND NOT already_verified THEN
        RAISE EXCEPTION 'Check active profile readers';
    END IF;
    UPDATE tokko_operator.profile_control SET mode=desired,readers_verified=desired<>'off',
        activated=CASE WHEN desired='off' THEN false ELSE activated END,
        cursor_id=CASE WHEN before_mode=desired THEN cursor_id ELSE NULL END,next_scan=now();
    PERFORM cron.alter_job(job_id,active:=desired<>'off');
END $$;
