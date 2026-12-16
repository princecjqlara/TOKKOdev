-- Dedicated data project. Store only id, name, and the sort key, without PSIDs or credentials.
CREATE TABLE tokko_store.directory (
    token text PRIMARY KEY CHECK (token ~ '^[a-zA-Z0-9_-]{22}$'),
    page_id uuid NOT NULL,
    entries jsonb NOT NULL CHECK(jsonb_typeof(entries)='array' AND jsonb_array_length(entries)<=20000)
);
REVOKE ALL ON tokko_store.directory FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.tokko_shard_index_store(p_node text,p_project text,p_page uuid,p_token text,p_entries jsonb)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
    PERFORM tokko_store.guard(p_node,p_project);
    INSERT INTO tokko_store.directory(token,page_id,entries) VALUES(p_token,p_page,p_entries);
    RETURN jsonb_array_length(p_entries);
END $$;
CREATE FUNCTION public.tokko_shard_index_verify(p_node text,p_project text,p_page uuid,p_token text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
    PERFORM tokko_store.guard(p_node,p_project);
    RETURN (SELECT entries FROM tokko_store.directory WHERE token=p_token AND page_id=p_page);
END $$;

CREATE FUNCTION public.tokko_shard_search(p_node text,p_project text,p_page uuid,p_tokens text[],p_search text,p_limit int)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE result jsonb;
BEGIN
    PERFORM tokko_store.guard(p_node,p_project);
    IF cardinality(p_tokens) NOT BETWEEN 1 AND 256 OR p_limit NOT BETWEEN 1 AND 1000 OR length(p_search)>120
       OR p_tokens IS NULL OR p_search IS NULL OR p_limit IS NULL THEN RAISE EXCEPTION 'Invalid contact query'; END IF;
    WITH blocks AS MATERIALIZED (
        SELECT entries FROM tokko_store.directory WHERE page_id=p_page AND token=ANY(p_tokens)
    ), matches AS MATERIALIZED (
        SELECT x.id,x.stamp FROM blocks CROSS JOIN LATERAL jsonb_to_recordset(entries)
            AS x(id uuid,name text,stamp text)
        WHERE p_search='' OR x.name ILIKE '%'||p_search||'%'
    ), top_rows AS (
        SELECT id,stamp FROM matches ORDER BY stamp::bigint DESC NULLS FIRST,id ASC LIMIT p_limit
    )
    SELECT jsonb_build_object('blocks',(SELECT count(*) FROM blocks),
        'indexed',(SELECT sum(jsonb_array_length(entries)) FROM blocks),
        'count',(SELECT count(*) FROM matches),
        'items',coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY stamp::bigint DESC NULLS FIRST,id ASC)
                            FROM top_rows r),'[]'::jsonb)) INTO result;
    RETURN result;
END $$;

CREATE OR REPLACE FUNCTION public.tokko_shard_retire(p_node text, p_project text, p_tokens text[])
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE removed int; extras int;
BEGIN
    PERFORM tokko_store.guard(p_node,p_project);
    IF cardinality(p_tokens) NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'Invalid batch'; END IF;
    DELETE FROM tokko_store.objects WHERE token=ANY(p_tokens);
    GET DIAGNOSTICS removed=ROW_COUNT;
    DELETE FROM tokko_store.directory WHERE token=ANY(p_tokens);
    GET DIAGNOSTICS extras=ROW_COUNT;
    RETURN removed+extras;
END $$;
REVOKE ALL ON FUNCTION public.tokko_shard_search(text,text,uuid,text[],text,int),
    public.tokko_shard_index_store(text,text,uuid,text,jsonb),public.tokko_shard_index_verify(text,text,uuid,text)
    FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tokko_shard_search(text,text,uuid,text[],text,int),
    public.tokko_shard_index_store(text,text,uuid,text,jsonb),public.tokko_shard_index_verify(text,text,uuid,text)
    TO service_role;
