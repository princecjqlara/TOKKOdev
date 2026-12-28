-- Primary, 20261228_002. Run in a transaction with the hosted operator lock.
-- Keep existing 256-bucket Pages intact. Smaller Pages use 16 buckets.
DO $$
BEGIN
    IF (SELECT max(version) FROM app_private.schema_migrations) IS DISTINCT FROM '20261228_001'
        OR NOT EXISTS(SELECT FROM app_private.shard_progress WHERE mode='directory' AND indexing)
        OR NOT pg_try_advisory_xact_lock(hashtextextended('tokko.shards.auto',0))
        OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid='tokko_operator.tick()'::regprocedure)
            IS DISTINCT FROM '1ee33549d31d0747fcc6812e509e965c'
        OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid='app_private.shard_invalidate()'::regprocedure)
            IS DISTINCT FROM '803fc94301d76d9eaebb16f170aa82f2'
        OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid='public.tokko_shard_directory(uuid)'::regprocedure)
            IS DISTINCT FROM '609f0685fff2779422a673a3f3f073ba'
    THEN RAISE EXCEPTION 'Check directory version or operator lock'; END IF;
END $$;

ALTER TABLE app_private.shard_split_pages ADD COLUMN bucket_count int NOT NULL DEFAULT 256
    CHECK (bucket_count IN (16,256));

-- Split once. Newly promoted Pages rebuild before being readable. Never
-- merge a Page automatically. The trigger records subsequent changes.
CREATE FUNCTION tokko_operator.discover_pages() RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE promoted uuid[]; added int;
BEGIN
    WITH changed AS (
        UPDATE app_private.shard_split_pages p SET bucket_count=256
        WHERE p.bucket_count=16 AND EXISTS (
            SELECT 1 FROM public.contacts c WHERE c.page_id=p.page_id OFFSET 9999 LIMIT 1
        ) RETURNING p.page_id
    ) SELECT array_agg(page_id) INTO promoted FROM changed;
    INSERT INTO app_private.shard_split_pages(page_id,bucket_count)
        SELECT page_id,CASE WHEN count(*)>=10000 THEN 256 ELSE 16 END
        FROM public.contacts WHERE page_id IS NOT NULL GROUP BY page_id ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS added=ROW_COUNT;
    IF added>0 OR promoted IS NOT NULL THEN
        LOCK TABLE public.contacts IN SHARE MODE;
        DELETE FROM app_private.shard_directory WHERE page_id=ANY(promoted);
        DELETE FROM app_private.shard_dirty WHERE page_id=ANY(promoted);
    END IF;
    DELETE FROM app_private.shard_dirty d WHERE NOT EXISTS (
        SELECT FROM app_private.shard_split_pages p WHERE p.page_id=d.page_id);
END $$;
REVOKE ALL ON FUNCTION tokko_operator.discover_pages() FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION public.tokko_shard_directory(p_page uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
    SELECT CASE WHEN count(*)=p.bucket_count AND min(d.bucket)=0 AND max(d.bucket)=p.bucket_count-1 THEN
        jsonb_agg(jsonb_build_object('bucket',d.bucket,'node',d.node,'token',d.token,'total',d.total,
            'bucketCount',p.bucket_count) ORDER BY d.bucket)
        ELSE NULL END
    FROM app_private.shard_directory d JOIN app_private.shard_split_pages p USING(page_id)
    WHERE d.page_id=p_page AND (SELECT indexing FROM app_private.shard_progress)
      AND NOT EXISTS (SELECT FROM app_private.shard_dirty WHERE page_id=p_page)
    GROUP BY p.bucket_count
$$;

DO $patch$
DECLARE fn text; anchor text;
BEGIN
    fn:=replace(pg_get_functiondef('app_private.shard_invalidate()'::regprocedure),chr(13),'');
    fn:=replace(fn,'app_private.shard_bucket(OLD.page_id,OLD.psid)','app_private.shard_bucket(OLD.page_id,OLD.psid)%bucket_count');
    fn:=replace(fn,'app_private.shard_bucket(NEW.page_id,NEW.psid)','app_private.shard_bucket(NEW.page_id,NEW.psid)%bucket_count');
    IF array_length(string_to_array(fn,'%bucket_count'),1)<>3 THEN RAISE EXCEPTION 'Unexpected trigger'; END IF;
    EXECUTE fn;
    fn:=replace(pg_get_functiondef('tokko_operator.tick()'::regprocedure),chr(13),'');
    anchor:=$sql$INSERT INTO app_private.shard_split_pages(page_id)
            SELECT page_id FROM public.contacts GROUP BY page_id HAVING count(*)>=10000 ON CONFLICT DO NOTHING;
        GET DIAGNOSTICS added=ROW_COUNT;
        IF added>0 THEN LOCK TABLE public.contacts IN SHARE MODE; END IF;$sql$;
    IF position(anchor in fn)=0 THEN RAISE EXCEPTION 'Unexpected discovery'; END IF;
    fn:=replace(fn,anchor,'PERFORM tokko_operator.discover_pages();');
    fn:=replace(fn,'count(*)*256','coalesce(sum(bucket_count),0)');
    fn:=replace(fn,'generate_series(0,255)','generate_series(0,p.bucket_count-1)');
    fn:=replace(fn,'app_private.shard_bucket(page_id,psid) AS bucket',
        'app_private.shard_bucket(page_id,psid)%(SELECT bucket_count FROM app_private.shard_split_pages WHERE page_id=pg) AS bucket');
    IF position('sum(bucket_count)' in fn)=0 OR position('p.bucket_count-1' in fn)=0
       OR position('%(SELECT bucket_count' in fn)=0 THEN RAISE EXCEPTION 'Unexpected directory worker'; END IF;
    EXECUTE fn;
END $patch$;
SELECT tokko_operator.discover_pages();
INSERT INTO app_private.schema_migrations(version,description)
VALUES('20261228_002','Index all contact Pages with compact directories and verified promotion');
NOTIFY pgrst,'reload schema';
