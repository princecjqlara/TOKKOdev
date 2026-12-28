-- Compatibility for the deployed sender which uses one token per batch.
-- Retain only opaque replay keys on a store. An interrupted distributed
-- commit can be retried without performing the same receipt twice.
CREATE TABLE horizontal.result_keys (
    receipt bytea PRIMARY KEY, payload_hash bytea NOT NULL,
    processed_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON horizontal.result_keys FROM PUBLIC,anon,authenticated,service_role;
CREATE VIEW horizontal.recipient_batch AS SELECT NULL::uuid campaign,NULL::uuid page_id,
    NULL::uuid claim_token,NULL::text operation,NULL::jsonb items,NULL::int affected WHERE false;
CREATE FUNCTION horizontal.process_recipients() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE x jsonb; cid uuid; done boolean; msg text; receipt_key bytea; payload bytea; n integer;
BEGIN
    IF NEW.campaign IS NULL OR NEW.page_id IS NULL OR NEW.operation IS NULL
        OR NEW.operation NOT IN ('enqueue','complete','recurring','loop')
        OR jsonb_typeof(NEW.items) IS DISTINCT FROM 'array' OR jsonb_array_length(NEW.items) NOT BETWEEN 1 AND 500
        OR (NEW.operation='enqueue')<>(NEW.claim_token IS NULL)
        OR (SELECT count(DISTINCT value->>'contact_id') FROM jsonb_array_elements(NEW.items))<>jsonb_array_length(NEW.items)
    THEN RAISE EXCEPTION 'Invalid recipient batch'; END IF;
    NEW.affected:=0;
    FOR x IN SELECT value FROM jsonb_array_elements(NEW.items) ORDER BY value->>'contact_id' LOOP
        cid:=(x->>'contact_id')::uuid;
        PERFORM 1 FROM horizontal.contacts c JOIN horizontal.buckets b USING(bucket)
            WHERE c.id=cid AND c.page_id=NEW.page_id AND b.active AND b.epoch=(x->>'epoch')::bigint
            AND b.bucket=(x->>'bucket')::int FOR SHARE OF b,c;
        IF NOT FOUND THEN RAISE EXCEPTION 'Recipient ownership changed' USING ERRCODE='40001'; END IF;
        IF NEW.operation='enqueue' THEN
            INSERT INTO horizontal.campaign_recipients(campaign_id,contact_id,status,scheduled_at,next_scheduled_at)
            VALUES(NEW.campaign,cid,'pending',(x->>'scheduled_at')::timestamptz,(x->>'next_scheduled_at')::timestamptz)
            ON CONFLICT(campaign_id,contact_id) DO NOTHING;
            GET DIAGNOSTICS n=ROW_COUNT;
            NEW.affected:=NEW.affected+n;
            CONTINUE;
        END IF;
        IF jsonb_typeof(x->'success') IS DISTINCT FROM 'boolean' THEN RAISE EXCEPTION 'Missing outcome'; END IF;
        done:=(x->>'success')::boolean;
        msg:=CASE WHEN NOT done THEN coalesce(nullif(x->>'error_message',''),'Unknown delivery error') END;
        receipt_key:=sha256(uuid_send(NEW.campaign)||uuid_send(NEW.claim_token)||uuid_send(cid));
        payload:=sha256(convert_to(NEW.operation||(x-'bucket'-'epoch')::text,'UTF8'));
        INSERT INTO horizontal.result_keys VALUES(receipt_key,payload,now()) ON CONFLICT DO NOTHING;
        IF NOT FOUND THEN
            IF NOT EXISTS(SELECT FROM horizontal.result_keys k WHERE k.receipt=receipt_key AND k.payload_hash=payload)
            THEN RAISE EXCEPTION 'Conflicting result replay'; END IF;
            NEW.affected:=NEW.affected+1;
            CONTINUE;
        END IF;
        IF NEW.operation='complete' THEN
            DELETE FROM horizontal.campaign_recipients r WHERE r.campaign_id=NEW.campaign AND r.contact_id=cid
                AND r.status='processing' AND r.claim_token=NEW.claim_token;
        ELSE
            UPDATE horizontal.campaign_recipients r SET
                status=CASE WHEN NOT done THEN 'failed' WHEN NEW.operation='loop' THEN 'pending' ELSE 'sent' END,
                claim_token=NULL,claimed_at=NULL,error_message=msg,
                sent_at=CASE WHEN done AND NEW.operation='recurring' THEN now() ELSE r.sent_at END,
                message_id=CASE WHEN done THEN coalesce(nullif(x->>'message_id',''),r.message_id) ELSE r.message_id END,
                message_sent_count=CASE WHEN NEW.operation='loop' THEN coalesce(r.message_sent_count,0)+1 ELSE r.message_sent_count END,
                last_contacted_at=CASE WHEN done AND NEW.operation='loop' THEN now() ELSE r.last_contacted_at END,
                scheduled_at=CASE WHEN done AND NEW.operation='loop' THEN NULL ELSE r.scheduled_at END,
                next_scheduled_at=CASE WHEN done AND NEW.operation='loop' THEN (x->>'next_scheduled_at')::timestamptz ELSE r.next_scheduled_at END
            WHERE r.campaign_id=NEW.campaign AND r.contact_id=cid AND r.status='processing' AND r.claim_token=NEW.claim_token;
        END IF;
        IF NOT FOUND THEN RAISE EXCEPTION 'Unmatched claim' USING ERRCODE='40001'; END IF;
        IF NOT done AND msg<>'Campaign cancelled by user' THEN
            INSERT INTO horizontal.campaign_delivery_failures AS f
                (campaign_id,contact_id,error_message,diagnostic) VALUES(NEW.campaign,cid,msg,nullif(x->'diagnostic','null'))
            ON CONFLICT(campaign_id,contact_id) DO UPDATE SET
                error_message=excluded.error_message,failed_at=now(),attempt_count=least(32767,f.attempt_count+1),
                diagnostic=coalesce(excluded.diagnostic,f.diagnostic);
        END IF;
        NEW.affected:=NEW.affected+1;
    END LOOP;
    RETURN NEW;
END $$;
CREATE TRIGGER apply_recipients INSTEAD OF INSERT ON horizontal.recipient_batch
    FOR EACH ROW EXECUTE FUNCTION horizontal.process_recipients();
REVOKE ALL ON horizontal.recipient_batch FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION horizontal.process_recipients() FROM PUBLIC,anon,authenticated,service_role;
