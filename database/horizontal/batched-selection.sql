-- Validate explicit UUID selections without thousands of URL-sized reads.
CREATE FUNCTION public.tokko_horizontal_selection(p_page uuid,p_ids uuid[])
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET statement_timeout='20s' AS $$
BEGIN
    IF p_page IS NULL OR cardinality(p_ids) IS NULL OR cardinality(p_ids) NOT BETWEEN 1 AND 10000
       OR (SELECT count(DISTINCT id) FROM unnest(p_ids) id)<>cardinality(p_ids)
    THEN RETURN false; END IF;
    RETURN (SELECT count(DISTINCT id) FROM public.contacts
        WHERE page_id=p_page AND id=ANY(p_ids) AND psid IS NOT NULL AND psid<>'')=cardinality(p_ids);
END $$;
REVOKE ALL ON FUNCTION public.tokko_horizontal_selection(uuid,uuid[]) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tokko_horizontal_selection(uuid,uuid[]) TO service_role;

-- Keep the normal completion limit and the exact replay check. The owner
-- validates each Page, bucket and epoch before accepting the larger enqueue.
DO $selected$
DECLARE ddl text;
BEGIN
    SELECT replace(pg_get_functiondef(oid),chr(13),'') INTO STRICT ddl FROM pg_proc
        WHERE oid='horizontal.apply_routed_recipients(uuid,uuid,jsonb,text)'::regprocedure
          AND md5(replace(prosrc,chr(13),''))='2113fd1090b515a80479299a6fe01617';
    IF strpos(ddl,'jsonb_array_length(p_rows)>500')=0 THEN RAISE EXCEPTION 'Unexpected batch limit'; END IF;
    EXECUTE replace(ddl,'jsonb_array_length(p_rows)>500',
        'jsonb_array_length(p_rows)>(CASE WHEN p_mode=''enqueue'' THEN 5000 ELSE 500 END)');
    SELECT replace(pg_get_functiondef(oid),chr(13),'') INTO STRICT ddl FROM pg_proc
        WHERE oid='public.tokko_horizontal_enqueue_recipients(uuid,jsonb)'::regprocedure
          AND md5(replace(prosrc,chr(13),''))='04fa1dadf84c6c208ed62d1cdf86884e';
    IF strpos(ddl,'NOT BETWEEN 1 AND 500')=0 THEN RAISE EXCEPTION 'Unexpected enqueue limit'; END IF;
    EXECUTE replace(ddl,'NOT BETWEEN 1 AND 500','NOT BETWEEN 1 AND 5000');
END $selected$;
