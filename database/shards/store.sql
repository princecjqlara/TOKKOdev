-- Dedicated new databases only. The installer binds the node and project
-- through transaction-local settings after checking the connection target.
DO $$
BEGIN
    IF to_regclass('public.pages') IS NOT NULL OR to_regclass('public.contacts') IS NOT NULL
       OR EXISTS (SELECT FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind IN ('r','p','f'))
       OR current_setting('tokko.project') = 'ucirfbweulbvjxmvtiox' THEN
        RAISE EXCEPTION 'Expected a dedicated empty data project';
    END IF;
END $$;
CREATE SCHEMA tokko_store;
REVOKE ALL ON SCHEMA tokko_store FROM PUBLIC, anon, authenticated, service_role;
CREATE TABLE tokko_store.identity (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    node text NOT NULL CHECK (node ~ '^[a-z][a-z0-9_]{0,11}$' AND node <> 'primary'),
    project text NOT NULL CHECK (project ~ '^[a-z0-9]{20}$'),
    version int NOT NULL CHECK (version=1)
);
INSERT INTO tokko_store.identity(node,project,version)
VALUES(current_setting('tokko.node'),current_setting('tokko.project'),1);

CREATE TABLE tokko_store.objects (
    token text PRIMARY KEY CHECK (token ~ '^[a-zA-Z0-9_-]{22}$'),
    page_id uuid NOT NULL, contact_id uuid NOT NULL, campaign_id uuid,
    body jsonb NOT NULL,
    stored_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (octet_length(body::text)<=65536),
    CHECK (CASE WHEN campaign_id IS NULL THEN jsonb_typeof(body)='array'
        ELSE jsonb_typeof(body)='object' AND body ? 'kind' AND NOT body ? '_tokko' END)
);
REVOKE ALL ON ALL TABLES IN SCHEMA tokko_store FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION tokko_store.guard(p_node text, p_project text) RETURNS void
LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
BEGIN
    IF NOT EXISTS (SELECT FROM tokko_store.identity WHERE node=p_node AND project=p_project AND version=1)
    THEN RAISE EXCEPTION 'Invalid store binding'; END IF;
END $$;

CREATE FUNCTION public.tokko_shard_status(p_node text, p_project text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
    PERFORM tokko_store.guard(p_node,p_project);
    RETURN jsonb_build_object('version',1,'usedBytes',pg_database_size(current_database()),
        'objectsEstimate',greatest(0,(SELECT reltuples::bigint FROM pg_class WHERE oid='tokko_store.objects'::regclass)));
END $$;

CREATE FUNCTION public.tokko_shard_store(p_node text, p_project text, p_items jsonb) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE written int;
BEGIN
    PERFORM tokko_store.guard(p_node,p_project);
    IF jsonb_array_length(p_items) NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'Invalid batch'; END IF;
    -- Immutable versions. Never overwrite a live object on retry.
    INSERT INTO tokko_store.objects(token,page_id,contact_id,campaign_id,body)
    SELECT token,page_id,contact_id,campaign_id,body FROM jsonb_to_recordset(p_items)
        AS r(token text,page_id uuid,contact_id uuid,campaign_id uuid,body jsonb);
    GET DIAGNOSTICS written=ROW_COUNT;
    RETURN written;
END $$;

CREATE FUNCTION public.tokko_shard_read(p_node text, p_project text, p_page uuid, p_campaign uuid, p_tokens text[])
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
    PERFORM tokko_store.guard(p_node,p_project);
    IF cardinality(p_tokens) NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'Invalid batch'; END IF;
    RETURN coalesce((SELECT jsonb_agg(to_jsonb(o)-'stored_at') FROM tokko_store.objects o
        WHERE token=ANY(p_tokens) AND page_id=p_page AND campaign_id IS NOT DISTINCT FROM p_campaign),'[]'::jsonb);
END $$;

-- Reclamation uses only tokens previously retired by the coordinator.
CREATE FUNCTION public.tokko_shard_retire(p_node text, p_project text, p_tokens text[])
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE removed int;
BEGIN
    PERFORM tokko_store.guard(p_node,p_project);
    IF cardinality(p_tokens) NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'Invalid batch'; END IF;
    DELETE FROM tokko_store.objects WHERE token=ANY(p_tokens);
    GET DIAGNOSTICS removed=ROW_COUNT;
    RETURN removed;
END $$;
-- Batch verification spans several Pages. Only the worker knows the fresh random tokens.
CREATE FUNCTION public.tokko_shard_verify(p_node text, p_project text, p_tokens text[])
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
    PERFORM tokko_store.guard(p_node,p_project);
    IF cardinality(p_tokens) NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'Invalid batch'; END IF;
    RETURN coalesce((SELECT jsonb_agg(to_jsonb(o)-'stored_at') FROM tokko_store.objects o
        WHERE token=ANY(p_tokens)),'[]'::jsonb);
END $$;
REVOKE ALL ON FUNCTION tokko_store.guard(text,text) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.tokko_shard_verify(text,text,text[]) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tokko_shard_verify(text,text,text[]) TO service_role;
REVOKE ALL ON FUNCTION public.tokko_shard_status(text,text), public.tokko_shard_store(text,text,jsonb),
    public.tokko_shard_read(text,text,uuid,uuid,text[]), public.tokko_shard_retire(text,text,text[])
    FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tokko_shard_status(text,text), public.tokko_shard_store(text,text,jsonb),
    public.tokko_shard_read(text,text,uuid,uuid,text[]), public.tokko_shard_retire(text,text,text[])
    TO service_role;
NOTIFY pgrst,'reload schema';
