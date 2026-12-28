-- DB2 only. The server supplies immutable versions from an authorized
-- selection on the primary. Never look up profiles by PSID alone.
DO $$
BEGIN
    IF (SELECT max(version) FROM tokko_store.schema_migrations) IS DISTINCT FROM '20261228_004'
        OR NOT EXISTS (SELECT FROM tokko_store.identity WHERE node='db2' AND version=1)
        OR to_regclass('tokko_store.contact_profiles') IS NULL
    THEN RAISE EXCEPTION 'Check profile store baseline'; END IF;
END $$;

CREATE FUNCTION public.tokko_shard_profiles(p_node text,p_project text,p_page uuid,
    p_ids uuid[],p_versions uuid[])
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
    PERFORM tokko_store.guard(p_node,p_project);
    IF p_page IS NULL OR coalesce(cardinality(p_ids),0) NOT BETWEEN 1 AND 500
       OR cardinality(p_versions) IS DISTINCT FROM cardinality(p_ids)
       OR array_ndims(p_ids)<>1 OR array_ndims(p_versions)<>1
    THEN RAISE EXCEPTION 'Invalid profile batch'; END IF;
    RETURN (SELECT coalesce(jsonb_agg(jsonb_build_object('version',p.version,
        'body',jsonb_build_object('id',p.contact_id,'psid',p.psid,'page_id',p.page_id,
            'profile_pic',p.body->'profile_pic','best_contact_hours',p.body->'best_contact_hours',
            'interaction_count',p.body->'interaction_count','best_contact_confidence',p.body->'best_contact_confidence'))),'[]')
        FROM unnest(p_ids,p_versions) AS requested(id,version)
        JOIN tokko_store.contact_profiles p ON p.version=requested.version
            AND p.contact_id=requested.id AND p.page_id=p_page);
END $$;
REVOKE ALL ON FUNCTION public.tokko_shard_profiles(text,text,uuid,uuid[],uuid[]) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tokko_shard_profiles(text,text,uuid,uuid[],uuid[]) TO service_role;
INSERT INTO tokko_store.schema_migrations(version) VALUES ('20261228_005');
NOTIFY pgrst,'reload schema';
