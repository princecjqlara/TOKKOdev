-- All functions here are private. Only the existing four-hour job issues
-- intents. Never accept a bucket, forced direction or capacity from an RPC.
CREATE FUNCTION horizontal.online_prepare() RETURNS boolean
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE meter horizontal.capacity; choices jsonb; start_at int;
BEGIN
    SELECT candidate_offset INTO start_at FROM horizontal.online_control
        WHERE singleton AND enabled AND NOT pending FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN false; END IF;
    SELECT * INTO meter FROM horizontal.capacity WHERE singleton
        AND checked_at>clock_timestamp()-interval '2 minutes';
    IF horizontal.online_direction(meter.primary_bytes,meter.peer_bytes) IS NULL THEN
        UPDATE horizontal.online_control SET outcome=CASE WHEN meter.flags=3 THEN 'expand'
            WHEN meter.peer_bytes IS NULL THEN 'connectivity' ELSE 'within_limits' END;
        RETURN false;
    END IF;
    IF (SELECT busy FROM horizontal.samples ORDER BY measured DESC LIMIT 1)
        OR EXISTS(SELECT FROM horizontal.online_history WHERE elapsed_ms>=10000
            AND published_at>clock_timestamp()-interval '12 hours')
    THEN UPDATE horizontal.online_control SET outcome='busy'; RETURN false; END IF;
    IF EXISTS(SELECT FROM horizontal_peer.online_status WHERE ticket IS NOT NULL)
    THEN RAISE EXCEPTION 'Unmatched transfer journal'; END IF;
    SELECT jsonb_agg(to_jsonb(c)) INTO choices
        FROM horizontal.online_candidates(meter.primary_bytes,meter.peer_bytes,start_at) c;
    UPDATE horizontal.online_control SET alternatives=coalesce(choices,'[]'),checked_at=meter.checked_at,
        candidate_offset=CASE WHEN jsonb_array_length(choices)=8 THEN start_at+8 ELSE 0 END;
    RETURN horizontal.online_next();
END $$;

-- Only call after a known rollback, never on an ambiguous commit. A busy
-- candidate cannot starve the other seven or monopolize future schedules.
CREATE FUNCTION horizontal.online_next() RETURNS boolean
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE choices jsonb; candidate record; layout horizontal.owners;
BEGIN
    SELECT alternatives INTO STRICT choices FROM horizontal.online_control WHERE singleton FOR UPDATE NOWAIT;
    FOR candidate IN SELECT * FROM jsonb_to_recordset(choices)
        AS c(bucket int,source text,contacts int,estimated_bytes bigint) LOOP
        choices:=choices-0;
        IF EXISTS(SELECT FROM horizontal.online_history WHERE slot=candidate.bucket
            AND published_at>clock_timestamp()-interval '24 hours') THEN CONTINUE; END IF;
        SELECT * INTO layout FROM horizontal.owners WHERE bucket=candidate.bucket
            AND node=candidate.source AND state='ready' FOR UPDATE SKIP LOCKED;
        IF NOT FOUND THEN CONTINUE; END IF;
        UPDATE horizontal.online_control SET pending=true,ticket=gen_random_uuid(),slot=layout.bucket,
            source=layout.node,generation=layout.epoch,alternatives=choices,
            planned_count=candidate.contacts,planned_bytes=candidate.estimated_bytes,
            published=NULL,digest=NULL,outcome='planned';
        RETURN true;
    END LOOP;
    UPDATE horizontal.online_control SET alternatives='[]',outcome=CASE WHEN pending THEN 'busy' ELSE 'no_candidate' END;
    RETURN false;
END $$;

CREATE FUNCTION horizontal.online_idle(body jsonb) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE affected uuid[]; campaign_ids uuid[]; item record; n int:=0;
BEGIN
    SELECT array_agg(DISTINCT (value->>'page_id')::uuid) INTO affected FROM jsonb_array_elements(body->'contacts');
    SELECT array_agg(DISTINCT (value->>'campaign_id')::uuid) INTO campaign_ids FROM jsonb_array_elements(
        (body->'campaign_recipients') || (body->'campaign_delivery_failures'));
    FOR item IN SELECT * FROM public.pages WHERE id=ANY(affected) ORDER BY id FOR SHARE NOWAIT LOOP
        IF item.campaign_delivery_lease_until>clock_timestamp() OR item.messaging_auto_tag_lease_until>clock_timestamp()
        THEN RAISE EXCEPTION 'Busy Page' USING ERRCODE='55P03'; END IF;
        n:=n+1;
    END LOOP;
    IF n<>cardinality(affected) THEN RAISE EXCEPTION 'Missing Page'; END IF;
    IF EXISTS(SELECT FROM public.page_contact_imports WHERE page_id=ANY(affected) AND lease_until>clock_timestamp())
        OR EXISTS(SELECT FROM public.page_sync_leases WHERE page_id=ANY(affected) AND expires_at>clock_timestamp())
    THEN RAISE EXCEPTION 'Import or sync lease' USING ERRCODE='55P03'; END IF;
    n:=0;
    FOR item IN SELECT * FROM public.campaigns WHERE id=ANY(campaign_ids) ORDER BY id FOR SHARE NOWAIT LOOP
        IF item.status IS NULL OR item.status IN ('scheduled','sending') OR item.loop_status='active'
        THEN RAISE EXCEPTION 'Campaign running' USING ERRCODE='55P03'; END IF;
        n:=n+1;
    END LOOP;
    IF n<>coalesce(cardinality(campaign_ids),0) OR EXISTS(
        SELECT FROM jsonb_to_recordset((body->'campaign_recipients') || (body->'campaign_delivery_failures'))
            r(contact_id uuid,campaign_id uuid)
        JOIN jsonb_to_recordset(body->'contacts') c(id uuid,page_id uuid) ON c.id=r.contact_id
        JOIN public.campaigns a ON a.id=r.campaign_id WHERE c.page_id IS DISTINCT FROM a.page_id)
    THEN RAISE EXCEPTION 'Campaign scope mismatch'; END IF;
    -- A held dispatch can outlive a receipt deleted on the other side.
    IF EXISTS(SELECT FROM horizontal.dispatch_holds) AND EXISTS(
        SELECT FROM jsonb_to_recordset(body->'contacts') c(id uuid,page_id uuid)
        JOIN public.campaigns a ON a.page_id=c.page_id
        JOIN horizontal.dispatch_holds h ON h.member_key=sha256(uuid_send(a.id)||uuid_send(c.id)))
    THEN RAISE EXCEPTION 'Dispatch in doubt' USING ERRCODE='55P03'; END IF;
END $$;

-- Must start after COMMIT with a new foreign snapshot. The coordinator row
-- lock precedes *every* peer access. All supported writers pin that row.
CREATE FUNCTION horizontal.online_publish() RETURNS boolean
LANGUAGE plpgsql SET search_path=pg_catalog SET lock_timeout='100ms' AS $$
DECLARE w horizontal.online_control; body jsonb; saved jsonb; rev bigint; checksum bytea;
    started timestamptz:=clock_timestamp();
    main bigint; peer bigint; extension_schema name; connected boolean;
BEGIN
    SELECT * INTO STRICT w FROM horizontal.online_control WHERE singleton FOR UPDATE NOWAIT;
    IF NOT w.pending OR NOT w.enabled OR w.published IS NOT NULL OR w.outcome<>'planned'
        OR w.checked_at<clock_timestamp()-interval '2 minutes' THEN RETURN false; END IF;
    PERFORM horizontal.lock_parents(false);
    PERFORM FROM horizontal.owners WHERE bucket=w.slot AND state='ready' AND node=w.source
        AND epoch=w.generation AND destination IS NULL AND digest IS NULL FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RAISE EXCEPTION 'Placement changed'; END IF;
    SELECT n.nspname INTO STRICT extension_schema FROM pg_extension e
        JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='postgres_fdw';
    EXECUTE format('SELECT EXISTS(SELECT FROM %I.postgres_fdw_get_connections()
        WHERE server_name=''tokko_horizontal_store'')',extension_schema) INTO connected;
    IF connected OR current_setting('transaction_isolation')<>'read committed'
    THEN RAISE EXCEPTION 'Fresh owner snapshots required'; END IF;
    SELECT pg_database_size(current_database()),bytes INTO STRICT main,peer FROM horizontal_peer.storage_meter;
    IF horizontal.online_direction(main,peer) IS DISTINCT FROM w.source
        OR least(main,peer)+4*w.planned_bytes+8000000>350000000
    THEN RAISE EXCEPTION 'Capacity changed' USING ERRCODE='55P03'; END IF;
    IF w.source='primary' THEN
        body:=horizontal.online_snapshot(w.slot,w.generation);
        PERFORM horizontal.online_idle(body);
        INSERT INTO horizontal_peer.online_command(ticket,slot,generation,operation,body)
            VALUES(w.ticket,w.slot,w.generation+1,'copy',body)
            RETURNING online_command.body,online_command.revision INTO STRICT saved,rev;
    ELSE
        INSERT INTO horizontal_peer.online_command(ticket,slot,generation,operation)
            VALUES(w.ticket,w.slot,w.generation,'snapshot')
            RETURNING online_command.body,online_command.revision INTO STRICT body,rev;
        PERFORM horizontal.online_idle(body);
        saved:=horizontal.online_copy(w.slot,w.generation+1,body);
    END IF;
    checksum:=sha256(convert_to(body::text,'UTF8'));
    IF saved::text IS DISTINCT FROM body::text OR checksum IS NULL OR rev IS NULL OR rev<=w.revision
        OR jsonb_array_length(body->'contacts') IS DISTINCT FROM w.planned_count
        OR least(main,peer)+4*octet_length(body::text)+8000000>350000000
        OR NOT EXISTS(SELECT FROM horizontal_peer.online_status s WHERE s.ticket=w.ticket AND s.digest=checksum
            AND s.slot=w.slot AND s.revision=rev)
    THEN RAISE EXCEPTION 'Transfer verification failed'; END IF;
    IF w.source='primary' THEN
        PERFORM horizontal.online_retire(w.slot,w.generation,checksum);
    END IF;
    UPDATE horizontal.owners SET node=CASE w.source WHEN 'primary' THEN 'db2' ELSE 'primary' END,
        epoch=epoch+1 WHERE bucket=w.slot;
    IF clock_timestamp()-started>interval '12 seconds' THEN
        RAISE EXCEPTION 'Transfer time budget exhausted' USING ERRCODE='57014';
    END IF;
    INSERT INTO horizontal.online_history(ticket,slot,source,generation,contacts,estimated_bytes,elapsed_ms)
        VALUES(w.ticket,w.slot,w.source,w.generation,w.planned_count,w.planned_bytes,
            (extract(epoch FROM clock_timestamp()-started)*1000)::int);
    UPDATE horizontal.online_control SET published=pg_current_xact_id(),revision=rev,
        digest=checksum,outcome='published';
    RETURN true;
END $$;

-- The local commit decides. A missing peer ticket is also valid after
-- successful peer cleanup and a lost coordinator commit reply.
CREATE FUNCTION horizontal.online_reconcile() RETURNS text
LANGUAGE plpgsql SET search_path=pg_catalog SET lock_timeout='100ms' AS $$
DECLARE w horizontal.online_control; r horizontal.owners; j record; op text; result text;
    extension_schema name; connected boolean;
BEGIN
    SELECT * INTO STRICT w FROM horizontal.online_control WHERE singleton FOR UPDATE NOWAIT;
    IF NOT w.pending THEN RETURN 'idle'; END IF;
    SELECT * INTO STRICT r FROM horizontal.owners WHERE bucket=w.slot AND state='ready' FOR UPDATE NOWAIT;
    IF w.published IS NULL THEN
        IF r.node<>w.source OR r.epoch<>w.generation THEN RAISE EXCEPTION 'Ambiguous transfer'; END IF;
        result:=CASE WHEN w.outcome='planned' THEN 'interrupted' ELSE w.outcome END;
    ELSE
        IF r.node=w.source OR r.epoch<>w.generation+1 OR w.digest IS NULL
        THEN RAISE EXCEPTION 'Ambiguous publication'; END IF;
        result:='moved';
    END IF;
    SELECT n.nspname INTO STRICT extension_schema FROM pg_extension e
        JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='postgres_fdw';
    EXECUTE format('SELECT EXISTS(SELECT FROM %I.postgres_fdw_get_connections()
        WHERE server_name=''tokko_horizontal_store'')',extension_schema) INTO connected;
    IF connected OR current_setting('transaction_isolation')<>'read committed'
    THEN RAISE EXCEPTION 'Fresh owner snapshots required'; END IF;
    PERFORM horizontal.online_exclusion();
    SELECT * INTO STRICT j FROM horizontal_peer.online_status;
    IF j.revision<w.revision THEN RAISE EXCEPTION 'Peer revision regressed'; END IF;
    IF j.ticket IS NOT NULL THEN
        IF j.ticket<>w.ticket OR j.slot<>w.slot OR j.generation<>w.generation+(w.source='primary')::int
            OR (w.published IS NOT NULL AND (j.digest IS DISTINCT FROM w.digest OR j.revision<>w.revision))
        THEN RAISE EXCEPTION 'Unmatched transfer journal'; END IF;
        op:=CASE WHEN r.node='db2' THEN 'keep' ELSE 'retire' END;
        -- Older primary snapshots can still route to the original DB2 rows.
        IF op='retire' AND w.published IS NOT NULL THEN
            -- The current snapshot's xmin alone misses read-only sessions
            -- without a top-level XID. Compare each advertised snapshot
            -- horizon using PostgreSQL's wraparound-aware xid age.
            PERFORM pg_stat_clear_snapshot();
            IF EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database()
                AND pid<>pg_backend_pid() AND backend_xmin IS NOT NULL
                AND age(backend_xmin)>=age(w.published::xid))
            THEN RETURN 'readers'; END IF;
        END IF;
        INSERT INTO horizontal_peer.online_command(ticket,slot,generation,operation)
            VALUES(w.ticket,w.slot,j.generation,op);
    END IF;
    IF result='moved' THEN
        UPDATE horizontal.online_history SET reconciled_at=clock_timestamp() WHERE ticket=w.ticket;
        IF NOT FOUND THEN RAISE EXCEPTION 'Missing publication history'; END IF;
    END IF;
    UPDATE horizontal.online_control SET pending=false,outcome=result,finished_at=clock_timestamp(),alternatives='[]',
        candidate_offset=CASE WHEN result='moved' THEN 0 ELSE candidate_offset END;
    RETURN result;
END $$;
REVOKE ALL ON FUNCTION horizontal.online_prepare(),horizontal.online_next(),horizontal.online_idle(jsonb),
    horizontal.online_publish(),horizontal.online_reconcile() FROM PUBLIC,anon,authenticated,service_role;
