-- Primary after DB2 version 20261228_003. Keep the two-minute cadence.
-- Each request covers one Page and targets up to 20k indexed contacts.
DO $patch$
DECLARE f regprocedure:='tokko_operator.tick()'::regprocedure; fn text;
BEGIN
    IF (SELECT max(version) FROM app_private.schema_migrations) IS DISTINCT FROM '20261228_002'
        OR NOT pg_try_advisory_xact_lock(hashtextextended('tokko.shards.auto',0))
        OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid=f)
            IS DISTINCT FROM 'd81cb8266d19d0533abfd9ba5f87ad4c'
        THEN RAISE EXCEPTION 'Check primary baseline'; END IF;
    fn:=replace(pg_get_functiondef(f),'ORDER BY missing DESC,oldest,bucket LIMIT 32',
        $limit$ORDER BY missing DESC,oldest,bucket LIMIT (
            SELECT CASE WHEN count(*)=0 THEN 16
                ELSE greatest(1,least(96,20000*count(*)/greatest(sum(total),1))) END
            FROM app_private.shard_directory WHERE page_id=(SELECT page_id FROM chosen)
        )$limit$);
    IF position('least(96' in fn)=0 THEN RAISE EXCEPTION 'Check batch limit'; END IF;
    EXECUTE fn;
END $patch$;
INSERT INTO app_private.schema_migrations(version,description)
VALUES('20261228_003','Size search refresh batches by contact density');
