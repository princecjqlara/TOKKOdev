-- Install after bootstrap, relations and store on each owner. All functions
-- are invoker-only. No campaign is authorized by installing or importing data.
CREATE TABLE horizontal.campaign_gates (
    campaign_id uuid PRIMARY KEY,
    page_id uuid NOT NULL,
    generation bigint NOT NULL CHECK (generation > 0),
    active boolean NOT NULL DEFAULT false,
    manual_stop boolean NOT NULL DEFAULT true,
    cooldown_until timestamptz,
    lease_until timestamptz NOT NULL DEFAULT '-infinity'
);

-- Publish a new generation for each control change (including Stop/resume).
-- A delayed heartbeat may only extend the identical, current snapshot.
CREATE FUNCTION horizontal.refresh_gate(p_campaign uuid,p_page uuid,p_generation bigint,
    p_active boolean,p_manual_stop boolean,p_cooldown_until timestamptz,p_lease_until timestamptz)
RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
    IF p_lease_until > clock_timestamp() + interval '2 minutes' THEN
        RAISE EXCEPTION 'Campaign authorization exceeds two minutes';
    END IF;
    INSERT INTO horizontal.campaign_gates AS g
        (campaign_id,page_id,generation,active,manual_stop,cooldown_until,lease_until)
    VALUES (p_campaign,p_page,p_generation,p_active,p_manual_stop,p_cooldown_until,p_lease_until)
    ON CONFLICT (campaign_id) DO UPDATE SET generation=excluded.generation,
        active=excluded.active,manual_stop=excluded.manual_stop,
        cooldown_until=greatest(g.cooldown_until,excluded.cooldown_until),
        lease_until=excluded.lease_until
    WHERE g.page_id=excluded.page_id AND (g.generation<excluded.generation OR
        (g.generation=excluded.generation AND g.active=excluded.active
         AND g.manual_stop=excluded.manual_stop AND g.lease_until<=excluded.lease_until
         AND (g.cooldown_until IS NOT DISTINCT FROM excluded.cooldown_until
              OR (g.cooldown_until<=clock_timestamp() AND excluded.cooldown_until IS NULL))));
    RETURN FOUND;
END $$;

CREATE TABLE horizontal.queue_leases (
    campaign_id uuid NOT NULL,
    contact_id uuid NOT NULL,
    page_id uuid NOT NULL,
    bucket integer NOT NULL,
    epoch bigint NOT NULL,
    generation bigint NOT NULL,
    claim_token uuid PRIMARY KEY,
    claim_until timestamptz NOT NULL,
    dispatch_started_at timestamptz,
    UNIQUE(campaign_id,contact_id),
    FOREIGN KEY(campaign_id,contact_id) REFERENCES horizontal.campaign_recipients ON DELETE RESTRICT
);
CREATE INDEX queue_recovery ON horizontal.queue_leases(bucket,claim_until);
CREATE INDEX queue_pending ON horizontal.campaign_recipients
    (campaign_id,coalesce(next_scheduled_at,scheduled_at,created_at),contact_id) WHERE status='pending';

-- The coordinator must commit the aggregate and the unique claim_token
-- together before acknowledging. Only sent/failed increment campaign totals.
CREATE TABLE horizontal.receipt_outbox (
    claim_token uuid PRIMARY KEY,
    campaign_id uuid NOT NULL,
    page_id uuid NOT NULL,
    generation bigint NOT NULL,
    bucket integer NOT NULL,
    epoch bigint NOT NULL,
    contact_id uuid NOT NULL,
    outcome text NOT NULL CHECK(outcome IN ('sent','failed','retry')),
    error_message text,
    diagnostic jsonb,
    retry_at timestamptz,
    message_id text,
    completed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    acknowledged_at timestamptz
);
CREATE INDEX receipt_pending ON horizontal.receipt_outbox(bucket,completed_at,claim_token)
    WHERE acknowledged_at IS NULL;

CREATE FUNCTION horizontal.guard_queue_move() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
    IF TG_OP='UPDATE' AND NEW.bucket=OLD.bucket AND NEW.epoch=OLD.epoch
        AND (NEW.active OR NOT OLD.active) THEN RETURN NEW; END IF;
    IF EXISTS (SELECT 1 FROM horizontal.queue_leases WHERE bucket=OLD.bucket)
       OR EXISTS (SELECT 1 FROM horizontal.receipt_outbox WHERE bucket=OLD.bucket AND acknowledged_at IS NULL)
       OR EXISTS (SELECT 1 FROM horizontal.contacts c JOIN horizontal.campaign_recipients r
                   ON r.contact_id=c.id WHERE c.bucket=OLD.bucket AND
                   (r.status='processing' OR r.claim_token IS NOT NULL OR r.claimed_at IS NOT NULL))
    THEN RAISE EXCEPTION 'Drain claims and receipts before moving this bucket'; END IF;
    IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER guard_queue_move BEFORE UPDATE OR DELETE ON horizontal.buckets
    FOR EACH ROW EXECUTE FUNCTION horizontal.guard_queue_move();

CREATE FUNCTION horizontal.queue_authorized(p_campaign uuid,p_page uuid,p_generation bigint,
    p_bucket integer,p_epoch bigint) RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE gate horizontal.campaign_gates;
BEGIN
    PERFORM 1 FROM horizontal.buckets WHERE bucket=p_bucket AND epoch=p_epoch AND active FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
    SELECT * INTO gate FROM horizontal.campaign_gates
      WHERE campaign_id=p_campaign AND page_id=p_page AND generation=p_generation FOR SHARE;
    RETURN FOUND AND gate.active AND NOT gate.manual_stop AND gate.lease_until>clock_timestamp()
        AND (gate.cooldown_until IS NULL OR gate.cooldown_until<=clock_timestamp());
END $$;

-- Only pre-dispatch claims created here can be automatically reclaimed.
-- Imported processing rows and ambiguous provider outcomes stay held.
CREATE FUNCTION horizontal.recover_queue(p_bucket integer,p_epoch bigint,p_limit integer DEFAULT 500)
RETURNS integer LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE recovered integer;
BEGIN
    IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN RAISE EXCEPTION 'Invalid recovery limit'; END IF;
    PERFORM 1 FROM horizontal.buckets WHERE bucket=p_bucket AND epoch=p_epoch AND active FOR SHARE;
    IF NOT FOUND THEN RETURN 0; END IF;
    WITH expired AS (
        SELECT l.claim_token FROM horizontal.queue_leases l
        JOIN horizontal.campaign_recipients r USING(campaign_id,contact_id,claim_token)
        WHERE l.bucket=p_bucket AND l.epoch=p_epoch AND l.dispatch_started_at IS NULL
          AND l.claim_until<=statement_timestamp() AND r.status='processing'
        ORDER BY l.claim_until,l.claim_token LIMIT p_limit FOR UPDATE OF l,r SKIP LOCKED
    ), released AS (
        DELETE FROM horizontal.queue_leases l USING expired e WHERE l.claim_token=e.claim_token
        RETURNING l.campaign_id,l.contact_id,l.claim_token
    )
    UPDATE horizontal.campaign_recipients r SET status='pending',claim_token=NULL,claimed_at=NULL
    FROM released s WHERE r.campaign_id=s.campaign_id AND r.contact_id=s.contact_id AND r.claim_token=s.claim_token;
    GET DIAGNOSTICS recovered=ROW_COUNT;
    RETURN recovered;
END $$;

CREATE FUNCTION horizontal.claim_queue(p_campaign uuid,p_page uuid,p_generation bigint,
    p_bucket integer,p_epoch bigint,p_limit integer DEFAULT 25)
RETURNS TABLE(contact_id uuid,contact_psid text,contact_name text,contact_best_hour integer,
              claim_token uuid,claim_until timestamptz)
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
    IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN RAISE EXCEPTION 'Invalid claim limit'; END IF;
    IF NOT horizontal.queue_authorized(p_campaign,p_page,p_generation,p_bucket,p_epoch) THEN RETURN; END IF;
    PERFORM horizontal.recover_queue(p_bucket,p_epoch,p_limit);
    RETURN QUERY
    WITH candidates AS (
        SELECT r.contact_id FROM horizontal.campaign_recipients r
        JOIN horizontal.contacts c ON c.id=r.contact_id
        WHERE r.campaign_id=p_campaign AND c.page_id=p_page AND c.bucket=p_bucket
          AND r.status='pending' AND r.claim_token IS NULL AND r.claimed_at IS NULL
          AND coalesce(r.next_scheduled_at,r.scheduled_at,'-infinity')<=statement_timestamp()
        ORDER BY coalesce(r.next_scheduled_at,r.scheduled_at,r.created_at),r.contact_id
        LIMIT p_limit FOR UPDATE OF r SKIP LOCKED
    ), claimed AS (
        UPDATE horizontal.campaign_recipients r
        SET status='processing',claim_token=gen_random_uuid(),claimed_at=clock_timestamp()
        FROM candidates k WHERE r.campaign_id=p_campaign AND r.contact_id=k.contact_id
        RETURNING r.contact_id,r.claim_token,r.claimed_at
    ), leased AS (
        INSERT INTO horizontal.queue_leases AS l
            (campaign_id,contact_id,page_id,bucket,epoch,generation,claim_token,claim_until)
        SELECT p_campaign,k.contact_id,p_page,p_bucket,p_epoch,p_generation,k.claim_token,
               k.claimed_at+interval '10 minutes' FROM claimed k
        RETURNING l.contact_id,l.claim_token,l.claim_until
    )
    SELECT c.id,c.psid,c.name,c.best_contact_hour,l.claim_token,l.claim_until
    FROM leased l JOIN horizontal.contacts c ON c.id=l.contact_id;
END $$;

-- Call immediately before a provider attempt, after central Page/quota
-- authorization. Commit first. A second attempt with this token is denied.
CREATE FUNCTION horizontal.begin_delivery(p_campaign uuid,p_page uuid,p_generation bigint,
    p_bucket integer,p_epoch bigint,p_contact uuid,p_token uuid)
RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
    IF NOT horizontal.queue_authorized(p_campaign,p_page,p_generation,p_bucket,p_epoch) THEN RETURN false; END IF;
    UPDATE horizontal.queue_leases l SET dispatch_started_at=clock_timestamp()
    FROM horizontal.campaign_recipients r JOIN horizontal.contacts c ON c.id=r.contact_id
    WHERE l.claim_token=p_token AND l.contact_id=p_contact AND l.campaign_id=p_campaign
      AND l.page_id=p_page AND l.generation=p_generation AND l.bucket=p_bucket AND l.epoch=p_epoch
      AND l.dispatch_started_at IS NULL AND l.claim_until>clock_timestamp()
      AND r.contact_id=l.contact_id AND r.campaign_id=l.campaign_id AND r.claim_token=l.claim_token
      AND r.status='processing' AND c.page_id=p_page AND c.bucket=p_bucket;
    RETURN FOUND;
END $$;

-- Stop, cooldown and lease expiry must not discard a real provider receipt.
-- Match the generation at dispatch, never a newly refreshed gate. Retry only
-- for a confirmed non-delivery, with an explicit next attempt time.
CREATE FUNCTION horizontal.finish_queue(p_campaign uuid,p_page uuid,p_generation bigint,
    p_bucket integer,p_epoch bigint,p_contact uuid,p_token uuid,p_outcome text,
    p_error text DEFAULT NULL,p_diagnostic jsonb DEFAULT NULL,p_retry_at timestamptz DEFAULT NULL,
    p_message_id text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE finished_at timestamptz:=clock_timestamp();
BEGIN
    IF p_outcome IS NULL OR p_outcome NOT IN ('sent','failed','retry')
        OR (p_outcome='retry')<>(p_retry_at IS NOT NULL)
        OR (p_message_id IS NOT NULL AND p_outcome<>'sent')
    THEN RAISE EXCEPTION 'Invalid delivery outcome'; END IF;
    PERFORM 1 FROM horizontal.buckets WHERE bucket=p_bucket AND epoch=p_epoch AND active FOR SHARE;
    IF FOUND THEN
        DELETE FROM horizontal.queue_leases WHERE claim_token=p_token AND contact_id=p_contact
          AND campaign_id=p_campaign AND page_id=p_page AND generation=p_generation
          AND bucket=p_bucket AND epoch=p_epoch AND dispatch_started_at IS NOT NULL;
    END IF;
    IF NOT FOUND THEN
        RETURN EXISTS (SELECT 1 FROM horizontal.receipt_outbox
            WHERE claim_token=p_token AND contact_id=p_contact AND campaign_id=p_campaign
              AND page_id=p_page AND generation=p_generation AND bucket=p_bucket AND epoch=p_epoch
              AND outcome=p_outcome AND error_message IS NOT DISTINCT FROM p_error
              AND diagnostic IS NOT DISTINCT FROM p_diagnostic AND retry_at IS NOT DISTINCT FROM p_retry_at
              AND message_id IS NOT DISTINCT FROM p_message_id);
    END IF;
    UPDATE horizontal.campaign_recipients r SET
        status=CASE WHEN p_outcome='retry' THEN 'pending' ELSE p_outcome END,
        claim_token=NULL,claimed_at=NULL,
        sent_at=CASE WHEN p_outcome='sent' THEN finished_at ELSE r.sent_at END,
        last_contacted_at=CASE WHEN p_outcome='sent' THEN finished_at ELSE r.last_contacted_at END,
        message_sent_count=CASE WHEN p_outcome='sent' THEN coalesce(r.message_sent_count,0)+1 ELSE r.message_sent_count END,
        next_scheduled_at=coalesce(p_retry_at,r.next_scheduled_at),
        message_id=coalesce(p_message_id,r.message_id),
        error_message=CASE WHEN p_outcome<>'sent' THEN p_error END
    WHERE r.campaign_id=p_campaign AND r.contact_id=p_contact AND r.claim_token=p_token AND r.status='processing';
    IF NOT FOUND THEN RAISE EXCEPTION 'Recipient lease mismatch'; END IF;
    IF p_outcome='failed' THEN
        INSERT INTO horizontal.campaign_delivery_failures AS f
            (campaign_id,contact_id,error_message,failed_at,diagnostic)
        VALUES (p_campaign,p_contact,coalesce(nullif(p_error,''),'Unknown delivery error'),finished_at,p_diagnostic)
        ON CONFLICT (campaign_id,contact_id) DO UPDATE SET
            error_message=excluded.error_message,failed_at=excluded.failed_at,
            diagnostic=coalesce(excluded.diagnostic,f.diagnostic),attempt_count=least(32767,f.attempt_count+1);
    END IF;
    INSERT INTO horizontal.receipt_outbox
        (claim_token,campaign_id,page_id,generation,bucket,epoch,contact_id,outcome,
         error_message,diagnostic,retry_at,message_id,completed_at)
    VALUES (p_token,p_campaign,p_page,p_generation,p_bucket,p_epoch,p_contact,p_outcome,
            p_error,p_diagnostic,p_retry_at,p_message_id,finished_at);
    RETURN true;
END $$;

CREATE FUNCTION horizontal.ack_receipt(p_token uuid) RETURNS boolean
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
    UPDATE horizontal.receipt_outbox SET acknowledged_at=clock_timestamp()
        WHERE claim_token=p_token AND acknowledged_at IS NULL;
    RETURN FOUND OR EXISTS (SELECT 1 FROM horizontal.receipt_outbox WHERE claim_token=p_token);
END $$;

REVOKE ALL ON horizontal.queue_leases,horizontal.campaign_gates,horizontal.receipt_outbox FROM PUBLIC;
REVOKE ALL ON FUNCTION horizontal.refresh_gate(uuid,uuid,bigint,boolean,boolean,timestamptz,timestamptz),
    horizontal.queue_authorized(uuid,uuid,bigint,integer,bigint), horizontal.guard_queue_move(),
    horizontal.claim_queue(uuid,uuid,bigint,integer,bigint,integer),
    horizontal.begin_delivery(uuid,uuid,bigint,integer,bigint,uuid,uuid),
    horizontal.finish_queue(uuid,uuid,bigint,integer,bigint,uuid,uuid,text,text,jsonb,timestamptz,text),
    horizontal.recover_queue(integer,bigint,integer),horizontal.ack_receipt(uuid) FROM PUBLIC;
