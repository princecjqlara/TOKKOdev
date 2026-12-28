-- Owner section. Install on both owners after queue.sql, before linking the
-- private claim_batch view. Grant only the coordinator INSERT and SELECT.
-- This is the existing batch-token protocol. Never steal a single-recipient
-- lease from the independent dispatch/receipt protocol in queue.sql.
-- Retain one generation per campaign, never a recipient list. The issuing
-- transaction and request digest bind the second command to the first.
CREATE TABLE horizontal.claim_fences (
    campaign_id uuid PRIMARY KEY,
    page_id uuid NOT NULL,
    generation bigint NOT NULL CHECK(generation>0),
    issued_in xid8 NOT NULL,
    request_digest bytea NOT NULL
);
REVOKE ALL ON horizontal.claim_fences FROM PUBLIC,anon,authenticated,service_role;

CREATE VIEW horizontal.claim_batch AS
    SELECT NULL::uuid campaign_id, NULL::uuid page_id, NULL::bigint generation,
           NULL::timestamptz authorized_until, NULL::uuid token, NULL::integer batch_size,
           NULL::timestamptz due_at, NULL::boolean include_unscheduled,
           NULL::timestamptz stale_before, NULL::uuid[] selected, NULL::jsonb result
    WHERE false;

CREATE FUNCTION horizontal.accept_claim() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE locked jsonb; gate horizontal.campaign_gates; digest bytea;
BEGIN
    IF NEW.campaign_id IS NULL OR NEW.page_id IS NULL OR NEW.token IS NULL
       OR NEW.generation IS NULL OR NEW.generation<=0
       OR NEW.authorized_until IS NULL OR NEW.authorized_until<=clock_timestamp()
       OR NEW.authorized_until>clock_timestamp()+interval '2 minutes'
       OR NEW.batch_size IS NULL OR NEW.batch_size NOT BETWEEN 1 AND 500
       OR NEW.stale_before IS NULL OR NEW.stale_before>clock_timestamp()-interval '1 minute'
       OR NEW.include_unscheduled IS NULL OR NEW.result IS NOT NULL
       OR cardinality(NEW.selected) NOT BETWEEN 1 AND NEW.batch_size
    THEN RAISE EXCEPTION 'Invalid claim authorization'; END IF;

    -- The coordinator holds the live campaign and Page locks. An existing
    -- owner gate can veto delivery. This path never opens that other queue.
    SELECT * INTO gate FROM horizontal.campaign_gates WHERE campaign_id=NEW.campaign_id FOR SHARE;
    IF FOUND AND (gate.page_id<>NEW.page_id OR gate.generation>NEW.generation
        OR NOT gate.active OR gate.manual_stop OR gate.lease_until<=clock_timestamp()
        OR gate.cooldown_until>clock_timestamp())
    THEN RAISE EXCEPTION 'Owner campaign authorization rejected' USING ERRCODE='40001'; END IF;
    digest:=sha256(convert_to((to_jsonb(NEW)-'selected')::text,'UTF8'));
    IF NEW.selected IS NULL THEN
        INSERT INTO horizontal.claim_fences AS g
            (campaign_id,page_id,generation,issued_in,request_digest)
        VALUES (NEW.campaign_id,NEW.page_id,NEW.generation,pg_current_xact_id(),digest)
        ON CONFLICT(campaign_id) DO UPDATE SET
            generation=excluded.generation,issued_in=excluded.issued_in,request_digest=excluded.request_digest
        WHERE g.page_id=excluded.page_id AND g.generation<excluded.generation;
    ELSE
        PERFORM 1 FROM horizontal.claim_fences g WHERE g.campaign_id=NEW.campaign_id
            AND g.page_id=NEW.page_id AND g.generation=NEW.generation
            AND g.issued_in=pg_current_xact_id() AND g.request_digest=digest FOR SHARE;
    END IF;
    IF NOT FOUND THEN RAISE EXCEPTION 'Owner campaign authorization rejected' USING ERRCODE='40001'; END IF;

    -- Keep row locks through global ordering. Lock placement separately from
    -- recipients so that two campaigns can both use the same active bucket.
    WITH candidates AS (
        SELECT r.contact_id,c.bucket,b.epoch,
            CASE WHEN NEW.due_at IS NOT NULL THEN coalesce(r.next_scheduled_at,r.scheduled_at,r.created_at) END AS priority
        FROM horizontal.campaign_recipients r
        JOIN horizontal.contacts c ON c.id=r.contact_id
        JOIN horizontal.buckets b ON b.bucket=c.bucket AND b.active
        WHERE r.campaign_id=NEW.campaign_id AND c.page_id=NEW.page_id
          AND (NEW.selected IS NULL OR r.contact_id=ANY(NEW.selected))
          AND ((r.status='pending' AND r.claim_token IS NULL AND r.claimed_at IS NULL)
            OR (r.status='processing' AND r.claimed_at<NEW.stale_before))
          AND NOT EXISTS (SELECT FROM horizontal.queue_leases l
              WHERE l.campaign_id=r.campaign_id AND l.contact_id=r.contact_id)
          AND (NEW.due_at IS NULL OR r.scheduled_at<=NEW.due_at OR r.next_scheduled_at<=NEW.due_at
            OR (NEW.include_unscheduled AND r.scheduled_at IS NULL AND r.next_scheduled_at IS NULL))
        ORDER BY priority,r.contact_id LIMIT NEW.batch_size
        FOR UPDATE OF r SKIP LOCKED FOR SHARE OF b
    )
    SELECT coalesce(jsonb_agg(k),'[]') INTO locked FROM candidates k;

    IF NEW.selected IS NULL THEN
        NEW.result:=locked;
    ELSE
        IF jsonb_array_length(locked)<>cardinality(NEW.selected)
        THEN RAISE EXCEPTION 'Lost recipient locks' USING ERRCODE='40001'; END IF;
        WITH claimed AS (
            UPDATE horizontal.campaign_recipients r
            SET status='processing',claim_token=NEW.token,claimed_at=clock_timestamp()
            WHERE r.campaign_id=NEW.campaign_id AND r.contact_id=ANY(NEW.selected)
            RETURNING r.contact_id,r.claim_token
        )
        SELECT jsonb_agg(x) INTO NEW.result FROM (
            SELECT r.contact_id,c.psid AS contact_psid,c.name AS contact_name,
                   c.best_contact_hour AS contact_best_hour,r.claim_token
            FROM claimed r JOIN horizontal.contacts c ON c.id=r.contact_id AND c.page_id=NEW.page_id
        ) x;
    END IF;
    IF NEW.authorized_until<=clock_timestamp() OR gate.lease_until<=clock_timestamp()
    THEN RAISE EXCEPTION 'Owner claim authorization expired' USING ERRCODE='40001'; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER claim_command INSTEAD OF INSERT ON horizontal.claim_batch
    FOR EACH ROW EXECUTE FUNCTION horizontal.accept_claim();
REVOKE ALL ON horizontal.claim_batch FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION horizontal.accept_claim() FROM PUBLIC,anon,authenticated,service_role;

-- COORDINATOR ONLY
-- Install in the conversion transaction after compat.sql and the FDW link.
-- Never reset this sequence or truncate the corresponding owner fences.
CREATE SEQUENCE horizontal.claim_generation;
REVOKE ALL ON SEQUENCE horizontal.claim_generation FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION public.claim_campaign_recipients(
    p_campaign_id uuid,p_batch_size integer DEFAULT 25,p_due_at timestamptz DEFAULT NULL,
    p_include_unscheduled boolean DEFAULT false,p_lease interval DEFAULT interval '10 minutes')
RETURNS TABLE(contact_id uuid,contact_psid text,contact_name text,contact_best_hour integer,claim_token uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
    scope_page uuid; deadline timestamptz; gen bigint; batch_token uuid:=gen_random_uuid();
    cutoff timestamptz:=statement_timestamp()-p_lease;
    scope_count integer; part text; response jsonb; pool jsonb:='[]'; chosen jsonb; ids uuid[]; saved jsonb:='[]';
BEGIN
    IF p_batch_size IS NULL OR p_batch_size NOT BETWEEN 1 AND 500
    THEN RAISE EXCEPTION 'p_batch_size must be between 1 and 500'; END IF;
    IF p_lease IS NULL OR p_lease NOT BETWEEN interval '1 minute' AND interval '1 hour'
    THEN RAISE EXCEPTION 'p_lease must be between 1 minute and 1 hour'; END IF;
    IF p_include_unscheduled IS NULL THEN RAISE EXCEPTION 'Missing schedule mode'; END IF;

    -- Normal sends already hold a Page lease. The loop cron has no Page
    -- lease and must defer while another worker owns that Page.
    SELECT c.page_id,least(clock_timestamp()+interval '90 seconds',
           CASE WHEN NOT coalesce(c.is_loop,false) THEN p.campaign_delivery_lease_until END)
    INTO scope_page,deadline FROM public.campaigns c JOIN public.pages p ON p.id=c.page_id
    WHERE c.id=p_campaign_id AND (c.next_attempt_at IS NULL OR c.next_attempt_at<=clock_timestamp())
      AND (p.campaign_delivery_cooldown_until IS NULL OR p.campaign_delivery_cooldown_until<=clock_timestamp())
      AND ((NOT coalesce(c.is_loop,false) AND c.status='sending'
            AND p.campaign_delivery_owner IS NOT NULL AND p.campaign_delivery_lease_until>clock_timestamp())
        OR (c.is_loop AND c.loop_status='active' AND c.status IN ('scheduled','sending')
            AND (p.campaign_delivery_lease_until IS NULL OR p.campaign_delivery_lease_until<=clock_timestamp())))
    FOR SHARE OF c,p;
    IF NOT FOUND THEN RETURN; END IF;
    PERFORM horizontal.assert_layout();
    gen:=nextval('horizontal.claim_generation');

    -- Phase one returns at most N locked identities per owner. Phase two
    -- writes only the globally first N, using the same two transactions.
    FOR phase IN 1..2 LOOP
        FOREACH part IN ARRAY ARRAY['primary','db2'] LOOP
            IF phase=2 THEN
                SELECT array_agg((x->>'contact_id')::uuid) INTO ids
                FROM jsonb_array_elements(chosen) x WHERE x->>'node'=part;
                IF ids IS NULL THEN CONTINUE; END IF;
            END IF;
            IF part='primary' THEN
                INSERT INTO horizontal.claim_batch(campaign_id,page_id,generation,authorized_until,
                    token,batch_size,due_at,include_unscheduled,stale_before,selected)
                VALUES(p_campaign_id,scope_page,gen,deadline,batch_token,p_batch_size,
                    p_due_at,p_include_unscheduled,cutoff,ids)
                RETURNING claim_batch.result INTO STRICT response;
            ELSE
                INSERT INTO horizontal_peer.claim_batch(campaign_id,page_id,generation,authorized_until,
                    token,batch_size,due_at,include_unscheduled,stale_before,selected)
                VALUES(p_campaign_id,scope_page,gen,deadline,batch_token,p_batch_size,
                    p_due_at,p_include_unscheduled,cutoff,ids)
                RETURNING claim_batch.result INTO STRICT response;
            END IF;
            IF jsonb_typeof(response) IS DISTINCT FROM 'array' OR jsonb_array_length(response)>p_batch_size
            THEN RAISE EXCEPTION 'Malformed owner response'; END IF;
            IF phase=1 THEN
                SELECT pool || coalesce(jsonb_agg(x||jsonb_build_object('node',part)),'[]')
                INTO pool FROM jsonb_array_elements(response) x;
            ELSE
                IF jsonb_array_length(response)<>cardinality(ids) OR EXISTS(
                    SELECT FROM jsonb_array_elements(response) x
                    WHERE (x->>'claim_token')::uuid IS DISTINCT FROM batch_token OR x->>'contact_psid' IS NULL
                       OR (x->>'contact_id')::uuid <> ALL(ids))
                THEN RAISE EXCEPTION 'Invalid claim response'; END IF;
                saved:=saved||response;
            END IF;
        END LOOP;
        IF phase=1 THEN
            PERFORM 1 FROM horizontal.owners o JOIN jsonb_to_recordset(pool)
                AS k(bucket int,epoch bigint,node text) USING(bucket,epoch,node)
                WHERE o.state='ready' ORDER BY o.bucket FOR SHARE OF o;
            GET DIAGNOSTICS scope_count = ROW_COUNT;
            IF scope_count<>jsonb_array_length(pool) OR scope_count<>(
                SELECT count(DISTINCT (x->>'contact_id')::uuid) FROM jsonb_array_elements(pool) x)
            THEN RAISE EXCEPTION 'Stale or ambiguous owner' USING ERRCODE='40001'; END IF;
            SELECT coalesce(jsonb_agg(k),'[]') INTO chosen FROM (
                SELECT x.* FROM jsonb_to_recordset(pool) AS x(contact_id uuid,node text,priority timestamptz)
                ORDER BY x.priority,x.contact_id LIMIT p_batch_size
            ) k;
        END IF;
    END LOOP;
    IF deadline<=clock_timestamp() OR jsonb_array_length(chosen)<>(
        SELECT count(DISTINCT (x->>'contact_id')::uuid) FROM jsonb_array_elements(saved) x)
    THEN RAISE EXCEPTION 'Incomplete or expired claim batch' USING ERRCODE='40001'; END IF;
    RETURN QUERY
        SELECT r.* FROM jsonb_to_recordset(saved) AS r(contact_id uuid,contact_psid text,
            contact_name text,contact_best_hour integer,claim_token uuid)
        JOIN jsonb_to_recordset(chosen) AS k(contact_id uuid,priority timestamptz) ON k.contact_id=r.contact_id
        ORDER BY k.priority,k.contact_id;
END $$;
REVOKE ALL ON FUNCTION public.claim_campaign_recipients(uuid,integer,timestamptz,boolean,interval)
    FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.claim_campaign_recipients(uuid,integer,timestamptz,boolean,interval)
    TO service_role;
