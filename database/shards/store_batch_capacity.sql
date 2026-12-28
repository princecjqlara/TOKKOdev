-- DB2 first. Accept a burst of changes on a medium Page in a single
-- verified transaction. The encrypted endpoint retains its byte ceiling.
DO $$
DECLARE f regprocedure:='public.tokko_shard_index_batch(text,text,uuid,jsonb)'::regprocedure;
BEGIN
    IF (SELECT max(version) FROM tokko_store.schema_migrations) IS DISTINCT FROM '20261228_002'
        OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid=f)
            IS DISTINCT FROM 'a192027ed05030f37c8e16dc1e9d11f3'
        OR NOT EXISTS(SELECT FROM tokko_store.identity WHERE node='db2' AND version=1)
        THEN RAISE EXCEPTION 'Check store baseline'; END IF;
    EXECUTE replace(pg_get_functiondef(f),'expected NOT BETWEEN 1 AND 32','expected NOT BETWEEN 1 AND 96');
END $$;
INSERT INTO tokko_store.schema_migrations(version) VALUES ('20261228_003');
