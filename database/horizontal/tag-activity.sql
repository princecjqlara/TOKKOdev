-- The input functions are part of the original coordinator dump. Only
-- change their contact lookup. Preserve leases, quotas and dispatch checks.
DO $check$
BEGIN
    IF (SELECT max(version) FROM horizontal.routing_migrations) IS DISTINCT FROM '20261229_005'
       OR NOT horizontal.assert_layout()
       OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid='app_private.tag_scan_due(public.pages)'::regprocedure)
            IS DISTINCT FROM 'b58cfa328c7bce87b51e6e721e54fcf3'
       OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid='app_private.tokko_messaging_auto_tag()'::regprocedure)
            IS DISTINCT FROM 'd61f4efbd4a533489eb3cd122ec6b269'
       OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid='public.claim_messaging_auto_tag_page(uuid,uuid)'::regprocedure)
            IS DISTINCT FROM 'fed4449a7e4c527371371f65e4f0d092'
    THEN RAISE EXCEPTION 'Unexpected tag scheduler or owner baseline'; END IF;
END $check$;

-- The bound timestamp allows postgres_fdw to execute the entire GROUP BY
-- on DB2. Future events cannot hide a valid prior inbound timestamp.
CREATE FUNCTION horizontal.page_activity() RETURNS TABLE(page_id uuid,last_inbound_at timestamptz)
LANGUAGE plpgsql STABLE ROWS 100 SET search_path=pg_catalog AS $$
DECLARE cutoff timestamptz:=now();
BEGIN
    PERFORM horizontal.assert_layout();
    RETURN QUERY
    SELECT x.page_id,max(x.last_inbound_at) FROM (
        SELECT c.page_id,max(c.last_inbound_at) last_inbound_at FROM horizontal.live_contacts c
        WHERE c.last_inbound_at<=cutoff GROUP BY c.page_id
        UNION ALL
        SELECT c.page_id,max(c.last_inbound_at) FROM horizontal_peer.live_contacts c
        WHERE c.last_inbound_at<=cutoff GROUP BY c.page_id
    ) x GROUP BY x.page_id;
END $$;
REVOKE ALL ON FUNCTION horizontal.page_activity() FROM PUBLIC,anon,authenticated,service_role;

DO $update$
DECLARE body text; target regprocedure; alias_name text; contact_name text;
BEGIN
    SELECT replace(prosrc,chr(13),'') INTO STRICT body FROM pg_proc
        WHERE oid='app_private.tag_scan_due(public.pages)'::regprocedure;
    body:=replace(body,'EXISTS (SELECT FROM public.contacts recent WHERE recent.page_id=p.id
                AND recent.last_inbound_at >= now()-interval ''24 hours'' AND recent.last_inbound_at <= now())',
        'activity_at >= now()-interval ''24 hours''');
    body:=replace(body,'EXISTS (SELECT FROM public.contacts c WHERE c.page_id=p.id
              AND c.last_inbound_at > p.messaging_auto_tag_checked_at AND c.last_inbound_at <= now())',
        'activity_at > p.messaging_auto_tag_checked_at');
    IF strpos(body,'public.contacts')<>0 THEN RAISE EXCEPTION 'Unexpected tag predicate'; END IF;
    EXECUTE format('CREATE FUNCTION horizontal.tag_due(p public.pages,activity_at timestamptz) RETURNS boolean
        LANGUAGE sql STABLE SET search_path=pg_catalog AS %L',body);
    REVOKE ALL ON FUNCTION horizontal.tag_due(public.pages,timestamptz) FROM PUBLIC,anon,authenticated,service_role;
    FOREACH target IN ARRAY ARRAY['app_private.tokko_messaging_auto_tag()'::regprocedure,
                        'public.claim_messaging_auto_tag_page(uuid,uuid)'::regprocedure]
    LOOP
        alias_name:=CASE WHEN target='app_private.tokko_messaging_auto_tag()'::regprocedure THEN 'page' ELSE 'p' END;
        contact_name:=CASE WHEN alias_name='page' THEN 'contact' ELSE 'c' END;
        body:=replace(pg_get_functiondef(target),chr(13),'');
        body:=replace(body,'FROM public.pages '||alias_name||chr(10),'FROM public.pages '||alias_name||
            ' JOIN horizontal.page_activity() activity ON activity.page_id='||alias_name||'.id'||chr(10));
        body:=replace(body,'app_private.tag_scan_due('||alias_name||')',
            'horizontal.tag_due('||alias_name||',activity.last_inbound_at)');
        body:=regexp_replace(body,'EXISTS \(\s*SELECT 1 FROM public\.contacts '||contact_name||
            ' WHERE '||contact_name||'\.page_id = '||alias_name||'\.id\s+AND '||contact_name||
            '\.last_inbound_at >= NOW\(\) - INTERVAL ''7 days''\s+AND '||contact_name||
            '\.last_inbound_at <= NOW\(\)\s*\)','(activity.last_inbound_at >= NOW() - INTERVAL ''7 days'')');
        IF strpos(body,'public.contacts')<>0 OR strpos(body,'horizontal.page_activity()')=0
            OR strpos(body,'horizontal.tag_due(')=0 OR strpos(body,'activity.last_inbound_at >= NOW()')=0
        THEN RAISE EXCEPTION 'Unexpected tag job lookup %',target; END IF;
        EXECUTE body;
    END LOOP;
END $update$;
INSERT INTO horizontal.routing_migrations(version) VALUES('20261229_006');
