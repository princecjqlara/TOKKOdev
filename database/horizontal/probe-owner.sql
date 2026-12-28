-- Rollback-only private DB2 self-test. No application data or message sender.
DO $test$
DECLARE page uuid:=gen_random_uuid(); campaign_key uuid:=gen_random_uuid();
    token uuid:=gen_random_uuid(); cid uuid; slot int; items jsonb; response jsonb; n int;
BEGIN
    IF EXISTS(SELECT FROM horizontal.buckets) OR EXISTS(SELECT FROM horizontal.contacts)
       OR EXISTS(SELECT FROM horizontal.campaign_recipients)
    THEN RAISE EXCEPTION 'Require unassigned owner'; END IF;
    slot:=horizontal.bucket_for(page,'synthetic-link');
    INSERT INTO horizontal.buckets VALUES(slot,1,true);
    items:=jsonb_build_array(jsonb_build_object('page_id',page,'psid','synthetic-link','bucket',slot,'epoch',1));
    FOR i IN 1..2 LOOP
        INSERT INTO horizontal.write_batch(relation_name,page_id,items,operation)
          VALUES('contacts',page,items,'merge') RETURNING result INTO STRICT response;
        IF i=1 THEN cid:=(response->0->>'id')::uuid; END IF;
        IF cid IS NULL OR cid IS DISTINCT FROM (response->0->>'id')::uuid THEN RAISE EXCEPTION 'Identity changed'; END IF;
    END LOOP;
    INSERT INTO horizontal.mutate(relation_name,slot,placement_epoch,prior,replacement)
        SELECT 'contacts',slot,1,to_jsonb(c)-'bucket',(to_jsonb(c)-'bucket')||'{"name":"Synthetic"}'::jsonb
        FROM horizontal.contacts c WHERE c.id=cid;
    IF NOT EXISTS(SELECT FROM horizontal.contacts WHERE id=cid AND name='Synthetic') THEN RAISE EXCEPTION 'Mutation failed'; END IF;
    INSERT INTO horizontal.write_insight(operation,page_id,contact_id,bucket,epoch,item)
        VALUES('hour',page,cid,slot,1,jsonb_build_object('at',now(),'inbound',true,'hour',2));
    IF NOT EXISTS(SELECT FROM horizontal.contact_interaction_hourly_stats WHERE contact_id=cid)
        THEN RAISE EXCEPTION 'Missing interaction'; END IF;
    items:=jsonb_build_array(jsonb_build_object('contact_id',cid,'bucket',slot,'epoch',1));
    FOR i IN 1..2 LOOP
        INSERT INTO horizontal.recipient_batch(campaign,page_id,operation,items)
            VALUES(campaign_key,page,'enqueue',items) RETURNING affected INTO STRICT n;
        IF n IS DISTINCT FROM 2-i THEN RAISE EXCEPTION 'Duplicate enqueue'; END IF;
    END LOOP;
    FOR i IN 1..2 LOOP
        INSERT INTO horizontal.claim_batch(campaign_id,page_id,generation,authorized_until,
            token,batch_size,include_unscheduled,stale_before,selected)
        VALUES(campaign_key,page,1,now()+interval '60 seconds',token,1,true,now()-interval '10 minutes',
            CASE WHEN i=2 THEN ARRAY[cid] END)
        RETURNING result INTO STRICT response;
        IF (response->0->>'contact_id')::uuid IS DISTINCT FROM cid THEN RAISE EXCEPTION 'Claim failed'; END IF;
    END LOOP;
    FOR i IN 1..2 LOOP
        INSERT INTO horizontal.recipient_batch(campaign,page_id,claim_token,operation,items)
            VALUES(campaign_key,page,token,'complete',jsonb_build_array((items->0)||'{"success":true}'::jsonb))
            RETURNING affected INTO STRICT n;
        IF n IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'Receipt replay failed'; END IF;
    END LOOP;
    IF EXISTS(SELECT FROM horizontal.campaign_recipients) OR (SELECT count(*) FROM horizontal.result_keys)<>1
    THEN RAISE EXCEPTION 'Receipt mismatch'; END IF;
END $test$;
