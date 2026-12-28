-- Dedicated store only. Run in one transaction after checking the store ledger.
DO $$
BEGIN
    IF to_regclass('tokko_store.identity') IS NULL
       OR to_regclass('tokko_store.directory') IS NULL
       OR to_regprocedure('tokko_store.guard(text,text)') IS NULL THEN
        RAISE EXCEPTION 'Missing TOKKO store prerequisites';
    END IF;
    IF NOT EXISTS (SELECT FROM tokko_store.identity WHERE singleton AND version=1) THEN
        RAISE EXCEPTION 'Expected a version 1 TOKKO store';
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS tokko_store.schema_migrations (
    version text PRIMARY KEY,
    installed_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON tokko_store.schema_migrations FROM PUBLIC,anon,authenticated,service_role;
INSERT INTO tokko_store.schema_migrations(version) VALUES ('20261228_001');

CREATE FUNCTION public.tokko_shard_index_batch(p_node text,p_project text,p_page uuid,p_blocks jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
    expected integer;
    written integer;
    verified integer;
    hashes jsonb;
BEGIN
    PERFORM tokko_store.guard(p_node,p_project);
    IF p_page IS NULL OR jsonb_typeof(p_blocks) IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'Invalid directory batch';
    END IF;
    expected := jsonb_array_length(p_blocks);
    IF expected NOT BETWEEN 1 AND 32 OR EXISTS (
        SELECT FROM jsonb_array_elements(p_blocks) AS b(block)
        WHERE jsonb_typeof(block->'token') IS DISTINCT FROM 'string'
           OR jsonb_typeof(block->'entries') IS DISTINCT FROM 'array'
    ) THEN
        RAISE EXCEPTION 'Invalid directory batch';
    END IF;

    -- A duplicate token aborts the complete batch. Never overwrite a published version.
    INSERT INTO tokko_store.directory(token,page_id,entries)
    SELECT b.token,p_page,b.entries
    FROM jsonb_to_recordset(p_blocks) AS b(token text,entries jsonb);
    GET DIAGNOSTICS written=ROW_COUNT;

    SELECT count(*),jsonb_object_agg(d.token,encode(sha256(convert_to(d.entries::text,'UTF8')),'hex'))
    INTO verified,hashes
    FROM jsonb_to_recordset(p_blocks) AS b(token text,entries jsonb)
    JOIN tokko_store.directory d ON d.token=b.token AND d.page_id=p_page AND d.entries=b.entries;
    IF written<>expected OR verified<>expected THEN
        RAISE EXCEPTION 'Directory batch verification failed';
    END IF;
    RETURN hashes;
END $$;
REVOKE ALL ON FUNCTION public.tokko_shard_index_batch(text,text,uuid,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tokko_shard_index_batch(text,text,uuid,jsonb) TO service_role;
