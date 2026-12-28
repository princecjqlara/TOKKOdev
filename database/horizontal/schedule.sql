-- Run the first section on each owner, then the coordinator section only
-- on the primary. Install transactionally after queue.sql. Both the login
-- and cron start disabled. Provision different random login passwords using
-- the protected operator channel. Never include credentials in this file.
CREATE ROLE tokko_horizontal_balance NOLOGIN NOINHERIT CONNECTION LIMIT 3;
GRANT USAGE ON SCHEMA horizontal TO tokko_horizontal_balance;
GRANT SELECT,INSERT,DELETE,UPDATE ON horizontal.buckets,horizontal.contacts,horizontal.contact_tags,
    horizontal.workflow_automation_states,horizontal.outbound_message_events,horizontal.tokko_inquiry_events,
    horizontal.campaign_recipients,horizontal.contact_interaction_hourly_stats,
    horizontal.campaign_delivery_failures TO tokko_horizontal_balance;
GRANT SELECT ON horizontal.campaign_gates,horizontal.queue_leases,horizontal.receipt_outbox TO tokko_horizontal_balance;
GRANT EXECUTE ON FUNCTION horizontal.bucket_for(uuid,text) TO tokko_horizontal_balance;

CREATE TABLE horizontal.balance_window (
    singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
    window_id uuid, run_until timestamptz,
    CHECK ((window_id IS NULL)=(run_until IS NULL))
);
INSERT INTO horizontal.balance_window DEFAULT VALUES;
REVOKE ALL ON horizontal.balance_window FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT ON horizontal.balance_window TO tokko_horizontal_balance;

-- Both RLS policies use the same statement-local check. A missing or
-- expired authorization must fail the statement. Treating hidden rows as
-- an empty source during recovery would be unsafe.
CREATE FUNCTION horizontal.require_balance_window() RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE fence bigint:=hashtextextended('tokko.horizontal.writers',0);
BEGIN
    IF session_user<>'tokko_horizontal_balance' OR current_user<>session_user
       OR NOT EXISTS(SELECT FROM horizontal.balance_window
            WHERE window_id::text=current_setting('tokko.balance_window',true)
              AND run_until>clock_timestamp() AND run_until<=clock_timestamp()+interval '1 hour')
       OR NOT EXISTS(SELECT FROM pg_locks WHERE pid=pg_backend_pid() AND locktype='advisory'
            AND mode='ShareLock' AND granted AND objsubid=1
            AND classid::bigint=((fence>>32)&4294967295) AND objid::bigint=(fence&4294967295))
    THEN RAISE EXCEPTION 'Balance session is outside the pinned maintenance window' USING ERRCODE='42501';
    END IF;
    RETURN true;
END $$;
REVOKE ALL ON FUNCTION horizontal.require_balance_window() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION horizontal.require_balance_window() TO tokko_horizontal_balance;

-- Existing permissive policies (including PUBLIC) cannot override the
-- restrictive window check. Reject additional restrictive policies applying
-- to the maintenance login because they could silently hide part of a bucket.
CREATE FUNCTION horizontal.balance_policy_ready(p_table regclass) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $$
    SELECT EXISTS(SELECT FROM pg_roles r JOIN pg_class c ON c.oid=p_table
        WHERE r.rolname=current_user AND current_user=session_user AND r.rolname='tokko_horizontal_balance'
        AND NOT (r.rolsuper OR r.rolbypassrls OR r.rolinherit OR r.rolcreaterole OR r.rolcreatedb)
        AND NOT EXISTS(SELECT FROM pg_auth_members WHERE member=r.oid)
        AND c.relrowsecurity AND NOT c.relforcerowsecurity AND row_security_active(c.oid)
        AND (SELECT count(*) FROM pg_policy p WHERE p.polrelid=c.oid AND p.polcmd='*'
            AND p.polroles=ARRAY[r.oid]
            AND ((p.polname='tokko_balance_allow' AND p.polpermissive)
                OR (p.polname='tokko_balance_window' AND NOT p.polpermissive))
            AND pg_get_expr(p.polqual,p.polrelid)=pg_get_expr(p.polwithcheck,p.polrelid)
            AND regexp_replace(pg_get_expr(p.polqual,p.polrelid),'[[:space:]]','','g')
                =format('(SELECT%s()ASrequire_balance_window)','horizontal.require_balance_window'))=2
        AND NOT EXISTS(SELECT FROM pg_policy p WHERE p.polrelid=c.oid AND NOT p.polpermissive
            AND p.polname<>'tokko_balance_window' AND (0::oid=ANY(p.polroles) OR r.oid=ANY(p.polroles))))
$$;
REVOKE ALL ON FUNCTION horizontal.balance_policy_ready(regclass) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION horizontal.balance_policy_ready(regclass) TO tokko_horizontal_balance;

-- Retain the inherited policies. Apply the same narrow grants to the fresh
-- owner's relations and private queue metadata. A table owner continues to
-- serve existing SECURITY DEFINER functions without a BYPASSRLS login.
DO $scope$
DECLARE rel text; target regclass;
BEGIN
    FOREACH rel IN ARRAY ARRAY['buckets','contacts','contact_tags','workflow_automation_states',
        'outbound_message_events','tokko_inquiry_events','campaign_recipients','contact_interaction_hourly_stats',
        'campaign_delivery_failures','queue_leases','receipt_outbox','campaign_gates','owners']
    LOOP
        target:=to_regclass('horizontal.'||rel);
        IF rel='owners' AND target IS NULL THEN CONTINUE; END IF;
        IF target IS NULL OR EXISTS(SELECT FROM pg_class WHERE oid=target AND relforcerowsecurity)
           OR EXISTS(SELECT FROM pg_policy WHERE polrelid=target AND NOT polpermissive
                AND (0::oid=ANY(polroles) OR 'tokko_horizontal_balance'::regrole::oid=ANY(polroles)))
        THEN RAISE EXCEPTION 'Review row security before balancing %',rel; END IF;
        EXECUTE format('ALTER TABLE horizontal.%I ENABLE ROW LEVEL SECURITY',rel);
        EXECUTE format('CREATE POLICY tokko_balance_allow ON horizontal.%I AS PERMISSIVE FOR ALL
            TO tokko_horizontal_balance USING ((SELECT horizontal.require_balance_window()))
            WITH CHECK ((SELECT horizontal.require_balance_window()))',rel);
        EXECUTE format('CREATE POLICY tokko_balance_window ON horizontal.%I AS RESTRICTIVE FOR ALL
            TO tokko_horizontal_balance USING ((SELECT horizontal.require_balance_window()))
            WITH CHECK ((SELECT horizontal.require_balance_window()))',rel);
    END LOOP;
END $scope$;

-- The window stops new moves on expiry. Keep writers fenced until the
-- operator has checked that all placements are ready and cleared the window.
CREATE FUNCTION horizontal.balance_fence() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
    IF TG_TABLE_NAME='balance_window' THEN
        PERFORM pg_advisory_xact_lock(hashtextextended('tokko.horizontal.writers',0));
        IF TG_OP<>'UPDATE' THEN RAISE EXCEPTION 'Preserve the balance window row'; END IF;
    ELSE
        PERFORM pg_advisory_xact_lock_shared(hashtextextended('tokko.horizontal.writers',0));
        IF session_user='tokko_horizontal_balance' THEN
            IF NOT EXISTS(SELECT FROM horizontal.balance_window
                WHERE window_id::text=current_setting('tokko.balance_window',true)
                  AND run_until>clock_timestamp()) THEN
                RAISE EXCEPTION 'Maintenance window closed';
            END IF;
        ELSIF EXISTS(SELECT FROM horizontal.balance_window WHERE window_id IS NOT NULL) THEN
            RAISE EXCEPTION 'Maintenance window in progress' USING ERRCODE='40001';
        END IF;
    END IF;
    RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION horizontal.balance_fence() FROM PUBLIC,anon,authenticated,service_role;
DO $fences$
DECLARE rel text;
BEGIN
    FOREACH rel IN ARRAY ARRAY['balance_window','buckets','contacts','contact_tags','workflow_automation_states',
        'outbound_message_events','tokko_inquiry_events','campaign_recipients','contact_interaction_hourly_stats',
        'campaign_delivery_failures','queue_leases','receipt_outbox','campaign_gates']
    LOOP
        EXECUTE format('CREATE TRIGGER balance_fence BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE
            ON horizontal.%I FOR EACH STATEMENT EXECUTE FUNCTION horizontal.balance_fence()',rel);
    END LOOP;
END $fences$;

-- COORDINATOR ONLY
-- Optional approved target list for this window. Never store contact IDs.
-- A partial, duplicated or invalid list must halt the runner.
ALTER TABLE horizontal.balance_window ADD COLUMN db2_buckets integer[],
    ADD CHECK(db2_buckets IS NULL OR (window_id IS NOT NULL AND cardinality(db2_buckets)=2048));
CREATE TRIGGER balance_fence BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE
    ON horizontal.owners FOR EACH STATEMENT EXECUTE FUNCTION horizontal.balance_fence();
-- A crashed transfer leaves its window fenced until it can resume. The
-- operator may extend that same window, but cannot swap its target layout.
CREATE FUNCTION horizontal.protect_balance_window() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
    IF OLD.window_id IS NOT NULL AND (
        NEW.window_id IS DISTINCT FROM OLD.window_id OR NEW.db2_buckets IS DISTINCT FROM OLD.db2_buckets
    ) AND (SELECT count(*) FROM horizontal.owners WHERE state='ready')<>4096 THEN
        RAISE EXCEPTION 'Resume the unfinished transfer first';
    END IF;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION horizontal.protect_balance_window() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER protect_balance_window BEFORE UPDATE ON horizontal.balance_window
    FOR EACH ROW EXECUTE FUNCTION horizontal.protect_balance_window();
GRANT SELECT,UPDATE ON horizontal.owners TO tokko_horizontal_balance;
CREATE TABLE horizontal.balance_request (
    singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
    nonce uuid NOT NULL, window_id uuid NOT NULL, issued bigint NOT NULL
);
REVOKE ALL ON horizontal.balance_request FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION horizontal.balance_ready(p_window uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
    SELECT EXISTS(SELECT FROM horizontal.balance_window WHERE window_id=p_window
        AND run_until BETWEEN clock_timestamp()+interval '15 seconds' AND clock_timestamp()+interval '1 hour')
        AND NOT EXISTS(SELECT FROM cron.job WHERE active AND jobname IN
            ('tokko-contact-ownership','tokko-db2-directory','tokko-campaign-delivery','tokko-saved-data-workers'))
        AND NOT EXISTS(SELECT FROM public.pages WHERE campaign_delivery_lease_until>clock_timestamp()
            OR messaging_auto_tag_lease_until>clock_timestamp())
        AND NOT EXISTS(SELECT FROM public.page_contact_imports WHERE lease_until>clock_timestamp())
        AND NOT EXISTS(SELECT FROM horizontal.dispatch_holds)
        AND EXISTS(SELECT FROM pg_trigger WHERE tgrelid='horizontal.owners'::regclass
            AND tgname='balance_fence' AND tgenabled='O')
$$;
REVOKE ALL ON FUNCTION horizontal.balance_ready(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION horizontal.balance_ready(uuid) TO tokko_horizontal_balance;
CREATE FUNCTION horizontal.take_balance_request(p_nonce uuid,p_issued bigint) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE accepted uuid;
BEGIN
    DELETE FROM horizontal.balance_request r USING horizontal.balance_window w
    WHERE r.nonce=p_nonce AND r.issued=p_issued AND r.window_id=w.window_id
        AND abs(extract(epoch FROM clock_timestamp())-r.issued)<=30
        AND w.run_until BETWEEN clock_timestamp()+interval '90 seconds' AND clock_timestamp()+interval '1 hour'
        AND horizontal.balance_ready(w.window_id)
    RETURNING r.window_id INTO accepted;
    RETURN accepted;
END $$;
REVOKE ALL ON FUNCTION horizontal.take_balance_request(uuid,bigint) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION horizontal.take_balance_request(uuid,bigint) TO tokko_horizontal_balance;

-- Sign a single-use challenge. Neither the Vault key nor SQL credentials
-- enter pg_net, the job definition, request body or response.
CREATE FUNCTION horizontal.dispatch_balance() RETURNS bigint
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE k text; window_key uuid; stamp bigint:=floor(extract(epoch FROM clock_timestamp()));
    challenge uuid:=gen_random_uuid(); signed text;
BEGIN
    SELECT window_id INTO window_key FROM horizontal.balance_window
        WHERE run_until BETWEEN clock_timestamp()+interval '90 seconds' AND clock_timestamp()+interval '1 hour';
    IF window_key IS NULL THEN RETURN NULL; END IF;
    SELECT decrypted_secret INTO STRICT k FROM vault.decrypted_secrets WHERE name='tokko_horizontal_balance_v1';
    IF k IS NULL OR k !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'Invalid balance key'; END IF;
    signed:=encode(extensions.hmac('horizontal-balance:'||stamp||':'||challenge,k,'sha256'),'hex');
    INSERT INTO horizontal.balance_request(singleton,nonce,window_id,issued) VALUES(true,challenge,window_key,stamp)
        ON CONFLICT(singleton) DO UPDATE SET nonce=excluded.nonce,window_id=excluded.window_id,issued=excluded.issued;
    RETURN net.http_post(url:='https://ucirfbweulbvjxmvtiox.supabase.co/functions/v1/horizontal-balance',
        headers:=jsonb_build_object('x-tokko-issued',stamp::text,'x-tokko-nonce',challenge::text,'x-tokko-signature',signed),
        body:='{}'::jsonb,timeout_milliseconds:=65000);
END $$;
REVOKE ALL ON FUNCTION horizontal.dispatch_balance() FROM PUBLIC,anon,authenticated,service_role,tokko_horizontal_balance;
DO $job$
DECLARE job_id bigint;
BEGIN
    IF EXISTS(SELECT FROM cron.job WHERE jobname='tokko-horizontal-balance') THEN
        RAISE EXCEPTION 'Existing maintenance job must be reviewed';
    END IF;
    SELECT cron.schedule('tokko-horizontal-balance','* * * * *','SELECT horizontal.dispatch_balance()') INTO job_id;
    PERFORM cron.alter_job(job_id,active:=false);
END $job$;
