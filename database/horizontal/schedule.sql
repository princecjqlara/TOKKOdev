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

-- The window stops new moves on expiry. Keep writers fenced until the
-- operator has checked that all placements are ready and cleared the window.
CREATE FUNCTION horizontal.balance_fence() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
    IF TG_TABLE_NAME='balance_window' THEN
        PERFORM pg_advisory_xact_lock(hashtextextended('tokko.horizontal.writers',0));
    ELSE
        PERFORM pg_advisory_xact_lock_shared(hashtextextended('tokko.horizontal.writers',0));
        IF session_user='tokko_horizontal_balance' THEN
            IF NOT EXISTS(SELECT FROM horizontal.balance_window WHERE run_until>clock_timestamp()) THEN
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
GRANT SELECT,UPDATE ON horizontal.owners TO tokko_horizontal_balance;
CREATE TABLE horizontal.balance_request (
    singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
    nonce uuid NOT NULL, window_id uuid NOT NULL, issued bigint NOT NULL
);
REVOKE ALL ON horizontal.balance_request FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION horizontal.take_balance_request(p_nonce uuid,p_issued bigint) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE accepted uuid;
BEGIN
    DELETE FROM horizontal.balance_request r USING horizontal.balance_window w
    WHERE r.nonce=p_nonce AND r.issued=p_issued AND r.window_id=w.window_id
        AND abs(extract(epoch FROM clock_timestamp())-r.issued)<=30
        AND w.run_until BETWEEN clock_timestamp()+interval '90 seconds' AND clock_timestamp()+interval '1 hour'
        AND NOT EXISTS(SELECT FROM cron.job WHERE active AND jobname IN
            ('tokko-contact-ownership','tokko-db2-directory','tokko-campaign-delivery','tokko-saved-data-workers'))
        AND NOT EXISTS(SELECT FROM public.pages WHERE campaign_delivery_lease_until>clock_timestamp()
            OR messaging_auto_tag_lease_until>clock_timestamp())
        AND NOT EXISTS(SELECT FROM public.page_contact_imports WHERE lease_until>clock_timestamp())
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
    SELECT cron.schedule('tokko-horizontal-balance','*/2 * * * *','SELECT horizontal.dispatch_balance()') INTO job_id;
    PERFORM cron.alter_job(job_id,active:=false);
END $job$;
