-- Private primitives shared by both installed owners. All exports are
-- canonical PostgreSQL JSONB. No JS number or timestamp conversions.
CREATE FUNCTION horizontal.online_relations() RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
    SELECT ARRAY['contacts','contact_tags','workflow_automation_states',
        'outbound_message_events','tokko_inquiry_events','campaign_recipients',
        'contact_interaction_hourly_stats','campaign_delivery_failures']
$$;

CREATE FUNCTION horizontal.online_snapshot(slot int, generation bigint) RETURNS jsonb
LANGUAGE plpgsql SET search_path=pg_catalog SET timezone='UTC' SET bytea_output='hex' AS $$
DECLARE rel text; batch jsonb; body jsonb:='{}'; scope text; n integer; total integer:=0;
BEGIN
    PERFORM FROM horizontal.buckets WHERE bucket=slot AND active AND epoch=generation FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RAISE EXCEPTION 'Missing transfer source'; END IF;
    IF EXISTS(SELECT FROM horizontal.queue_leases WHERE bucket=slot)
        OR EXISTS(SELECT FROM horizontal.receipt_outbox WHERE bucket=slot AND acknowledged_at IS NULL)
    THEN RAISE EXCEPTION 'Pending owner work' USING ERRCODE='55P03'; END IF;
    FOREACH rel IN ARRAY horizontal.online_relations() LOOP
        scope:=CASE WHEN rel='contacts' THEN 'r.bucket=$1' ELSE
            'r.contact_id IN (SELECT id FROM horizontal.contacts WHERE bucket=$1)' END;
        -- Never treat SKIP LOCKED as a complete export. Bound the locks,
        -- payload and child count even if inventory changed since selection.
        EXECUTE format('SELECT count(*) FROM (SELECT 1 FROM horizontal.%I r WHERE %s
            LIMIT 2049 FOR UPDATE NOWAIT) s',rel,scope) INTO n USING slot;
        total:=total+n;
        IF total>2048 OR (rel='contacts' AND n NOT BETWEEN 1 AND 128) THEN
            RAISE EXCEPTION 'Oversized or empty transfer' USING ERRCODE='55P03';
        END IF;
        EXECUTE format('SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY to_jsonb(r)::text COLLATE "C"),''[]'')
            FROM horizontal.%I r WHERE %s',rel,scope) INTO batch USING slot;
        IF jsonb_array_length(batch)<>n THEN RAISE EXCEPTION 'Changed transfer scope'; END IF;
        body:=body||jsonb_build_object(rel,batch);
        IF octet_length(body::text)>2000000 THEN
            RAISE EXCEPTION 'Transfer payload exceeds limit' USING ERRCODE='55P03';
        END IF;
    END LOOP;
    IF EXISTS(SELECT FROM jsonb_to_recordset(body->'campaign_recipients')
        AS r(status text,claim_token uuid,claimed_at timestamptz)
        WHERE r.status IS NULL OR r.status NOT IN ('pending','sent','failed')
            OR r.claim_token IS NOT NULL OR r.claimed_at IS NOT NULL)
    THEN RAISE EXCEPTION 'Busy recipient' USING ERRCODE='55P03'; END IF;
    -- Owner-local authorization is independent of coordinator campaigns.
    -- Do not strand a manual gate or carry authorization across a move.
    IF EXISTS(SELECT FROM horizontal.campaign_gates WHERE campaign_id IN (
        SELECT (value->>'campaign_id')::uuid FROM jsonb_array_elements(
            body->'campaign_recipients' || (body->'campaign_delivery_failures'))))
    THEN RAISE EXCEPTION 'Owner gate present' USING ERRCODE='55P03'; END IF;
    RETURN body;
END $$;

CREATE FUNCTION horizontal.online_copy(slot int,generation bigint,body jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE rel text; scope text; saved jsonb; n integer;
BEGIN
    IF body IS NULL OR octet_length(body::text)>2000000 OR generation<2
        OR EXISTS(SELECT FROM horizontal.buckets WHERE bucket=slot)
    THEN RAISE EXCEPTION 'Invalid transfer destination'; END IF;
    INSERT INTO horizontal.buckets VALUES(slot,generation,false);
    FOREACH rel IN ARRAY horizontal.online_relations() LOOP
        scope:=CASE WHEN rel='contacts' THEN 'r.bucket=$2' ELSE
            'r.contact_id IN (SELECT id FROM horizontal.contacts WHERE bucket=$2)' END;
        EXECUTE format('INSERT INTO horizontal.%1$I OVERRIDING SYSTEM VALUE SELECT r.*
            FROM jsonb_populate_recordset(NULL::horizontal.%1$I,$1) r WHERE %2$s',rel,scope)
            USING body->rel,slot;
        GET DIAGNOSTICS n=ROW_COUNT;
        IF n IS DISTINCT FROM jsonb_array_length(body->rel) THEN RAISE EXCEPTION 'Incomplete copy'; END IF;
    END LOOP;
    -- Still transaction-private. Re-read every stored field, including
    -- queue times, opaque IDs, diagnostics and hourly statistics.
    UPDATE horizontal.buckets SET active=true WHERE bucket=slot AND epoch=generation;
    saved:=horizontal.online_snapshot(slot,generation);
    IF saved::text IS DISTINCT FROM body::text THEN RAISE EXCEPTION 'Transfer readback mismatch'; END IF;
    RETURN saved;
END $$;

CREATE FUNCTION horizontal.online_retire(slot int,generation bigint,expected bytea) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE rel text; body jsonb; n int; tables text[]:=horizontal.online_relations();
BEGIN
    body:=horizontal.online_snapshot(slot,generation);
    IF sha256(convert_to(body::text,'UTF8')) IS DISTINCT FROM expected
    THEN RAISE EXCEPTION 'Source changed before retirement'; END IF;
    FOR i IN REVERSE cardinality(tables)..2 LOOP
        rel:=tables[i];
        EXECUTE format('DELETE FROM horizontal.%I WHERE contact_id IN
            (SELECT id FROM horizontal.contacts WHERE bucket=$1)',rel) USING slot;
        GET DIAGNOSTICS n=ROW_COUNT;
        IF n<>jsonb_array_length(body->rel) THEN RAISE EXCEPTION 'Incomplete dependency retirement'; END IF;
    END LOOP;
    DELETE FROM horizontal.contacts WHERE bucket=slot;
    GET DIAGNOSTICS n=ROW_COUNT;
    IF n<>jsonb_array_length(body->'contacts') THEN RAISE EXCEPTION 'Incomplete contact retirement'; END IF;
    DELETE FROM horizontal.buckets WHERE bucket=slot AND epoch=generation;
    IF NOT FOUND THEN RAISE EXCEPTION 'Lost source epoch'; END IF;
END $$;
REVOKE ALL ON FUNCTION horizontal.online_relations(),horizontal.online_snapshot(int,bigint),
    horizontal.online_copy(int,bigint,jsonb),horizontal.online_retire(int,bigint,bytea)
    FROM PUBLIC,anon,authenticated,service_role;
