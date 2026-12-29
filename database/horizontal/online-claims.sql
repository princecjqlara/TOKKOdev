-- DB2 first. Leave the optional field last so an older coordinator can
-- keep issuing claims before the companion migration commits. Preserve
-- the existing view grants, trigger, receipt holds and generation fence.
CREATE OR REPLACE VIEW horizontal.claim_batch AS
    SELECT NULL::uuid campaign_id, NULL::uuid page_id, NULL::bigint generation,
           NULL::timestamptz authorized_until, NULL::uuid token, NULL::integer batch_size,
           NULL::timestamptz due_at, NULL::boolean include_unscheduled,
           NULL::timestamptz stale_before, NULL::uuid[] selected, NULL::jsonb result,
           NULL::integer excluded_bucket
    WHERE false;

DO $peer$
DECLARE
    ddl text;
    original constant text := 'AND (NEW.selected IS NULL OR r.contact_id=ANY(NEW.selected))';
BEGIN
    SELECT replace(pg_get_functiondef(oid),chr(13),'') INTO ddl FROM pg_proc
    WHERE oid='horizontal.accept_claim()'::regprocedure
      AND md5(replace(prosrc,chr(13),''))='760fc40738d3adb75fbb62b2686a2e01';
    IF ddl IS NULL OR strpos(ddl,original)=0 THEN
        RAISE EXCEPTION 'Unexpected DB2 claim handler';
    END IF;
    -- Apply before ordering, LIMIT and locking on both claim phases.
    EXECUTE replace(ddl,original,
        'AND (NEW.excluded_bucket IS NULL OR c.bucket<>NEW.excluded_bucket)' || chr(10) || '          ' || original);
END $peer$;

-- COORDINATOR ONLY
ALTER FOREIGN TABLE horizontal_peer.claim_batch ADD COLUMN excluded_bucket integer;

DO $coordinator$
DECLARE
    ddl text;
    original constant text := $old$                INSERT INTO horizontal_peer.claim_batch(campaign_id,page_id,generation,authorized_until,
                    token,batch_size,due_at,include_unscheduled,stale_before,selected)
                VALUES(p_campaign_id,scope_page,gen,deadline,batch_token,p_batch_size,
                    p_due_at,p_include_unscheduled,cutoff,ids)$old$;
    replacement constant text := $new$                INSERT INTO horizontal_peer.claim_batch(campaign_id,page_id,generation,authorized_until,
                    token,batch_size,due_at,include_unscheduled,stale_before,selected,excluded_bucket)
                VALUES(p_campaign_id,scope_page,gen,deadline,batch_token,p_batch_size,
                    p_due_at,p_include_unscheduled,cutoff,ids,peer_exclusion)$new$;
BEGIN
    SELECT replace(pg_get_functiondef(oid),chr(13),'') INTO ddl FROM pg_proc
    WHERE oid='horizontal.claim_recipients(uuid,uuid,integer,timestamptz,boolean,interval)'::regprocedure
      AND md5(replace(prosrc,chr(13),''))='a2866677d4d6efacda49f01e0bb4d4f7';
    IF ddl IS NULL OR strpos(ddl,original)=0 OR strpos(ddl,'    scope_page uuid;')=0 THEN
        RAISE EXCEPTION 'Unexpected coordinator claim handler';
    END IF;
    -- A DB2 copy can survive an ambiguous commit or await collection.
    -- Bind the same exclusion to both commands, since the DB2 request
    -- digest covers every field except the second phase's selected IDs.
    ddl:=replace(ddl,'    scope_page uuid;',$declare$    peer_exclusion integer;
    scope_page uuid;$declare$);
    ddl:=replace(ddl,'    PERFORM horizontal.assert_layout();',
        '    PERFORM horizontal.assert_layout(); peer_exclusion:=horizontal.online_exclusion();');
    IF strpos(ddl,'peer_exclusion:=')=0 THEN RAISE EXCEPTION 'Missing claim fence'; END IF;
    EXECUTE replace(ddl,original,replacement);
END $coordinator$;
