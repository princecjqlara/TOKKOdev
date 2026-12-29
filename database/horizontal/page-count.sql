-- DB2. Compute the count locally so a Page total transfers one row.
DO $$ BEGIN
    IF (SELECT max(version) FROM horizontal.routing_migrations) IS DISTINCT FROM '20261229_003'
        OR (SELECT count(*) FROM horizontal.buckets WHERE active)<>2048
        OR EXISTS(SELECT FROM horizontal.queue_leases)
    THEN RAISE EXCEPTION 'Unexpected peer count migration baseline'; END IF;
END $$;
CREATE VIEW horizontal.page_counts AS
    SELECT page_id,count(*) AS n FROM horizontal.live_contacts GROUP BY page_id;
REVOKE ALL ON horizontal.page_counts FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT ON horizontal.page_counts TO tokko_horizontal_link;
INSERT INTO horizontal.routing_migrations(version) VALUES ('20261229_004');

-- COORDINATOR ONLY
DO $$ BEGIN
    IF (SELECT max(version) FROM horizontal.routing_migrations) IS DISTINCT FROM '20261229_004'
        OR (SELECT count(*) FROM horizontal.owners WHERE node='db2' AND state='ready')<>2048
        OR NOT horizontal.assert_layout()
        OR EXISTS(SELECT FROM horizontal.dispatch_holds)
    THEN RAISE EXCEPTION 'Unexpected primary count migration baseline'; END IF;
END $$;
CREATE FOREIGN TABLE horizontal_peer.page_counts(page_id uuid,n bigint)
    SERVER tokko_horizontal_store OPTIONS(schema_name 'horizontal',table_name 'page_counts',updatable 'false');
REVOKE ALL ON horizontal_peer.page_counts FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION public.tokko_horizontal_page_count(p_page uuid) RETURNS bigint
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
    IF p_page IS NULL THEN RAISE EXCEPTION 'Missing Page'; END IF;
    PERFORM horizontal.assert_layout();
    RETURN (SELECT count(*) FROM horizontal.live_contacts WHERE page_id=p_page)
        + coalesce((SELECT n FROM horizontal_peer.page_counts WHERE page_id=p_page),0);
END $$;
REVOKE ALL ON FUNCTION public.tokko_horizontal_page_count(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tokko_horizontal_page_count(uuid) TO service_role;
INSERT INTO horizontal.routing_migrations(version) VALUES ('20261229_005');
NOTIFY pgrst,'reload schema';
