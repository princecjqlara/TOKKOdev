-- Coordinator. Every route stays ready. Make primary MVCC the publication
-- point, including the interval between a foreign and a local commit.
CREATE TABLE horizontal.online_control(
    singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
    enabled boolean NOT NULL DEFAULT false,
    pending boolean NOT NULL DEFAULT false,
    ticket uuid, slot integer REFERENCES horizontal.owners(bucket),
    source text CHECK(source IN ('primary','db2')), generation bigint,
    checked_at timestamptz, planned_count integer, planned_bytes bigint,
    alternatives jsonb NOT NULL DEFAULT '[]', candidate_offset int NOT NULL DEFAULT 0,
    published xid8, revision bigint NOT NULL DEFAULT 0, digest bytea,
    finished_at timestamptz, outcome text NOT NULL DEFAULT 'disabled',
    CHECK(NOT pending OR (slot IS NOT NULL AND ticket IS NOT NULL AND generation IS NOT NULL AND source IS NOT NULL))
);
INSERT INTO horizontal.online_control DEFAULT VALUES;
CREATE TABLE horizontal.online_history(
    ticket uuid PRIMARY KEY, slot int NOT NULL, source text NOT NULL, generation bigint NOT NULL,
    contacts int NOT NULL, estimated_bytes bigint NOT NULL, elapsed_ms integer NOT NULL,
    published_at timestamptz NOT NULL DEFAULT clock_timestamp(), reconciled_at timestamptz
);
CREATE INDEX online_recent ON horizontal.online_history(slot,published_at);
REVOKE ALL ON horizontal.online_history FROM PUBLIC,anon,authenticated,service_role;
IMPORT FOREIGN SCHEMA horizontal LIMIT TO (online_command,online_status)
    FROM SERVER tokko_horizontal_store INTO horizontal_peer;
ALTER FOREIGN TABLE horizontal_peer.online_command OPTIONS (ADD updatable 'true');
REVOKE ALL ON horizontal.online_control,horizontal_peer.online_command,horizontal_peer.online_status
    FROM PUBLIC,anon,authenticated,service_role;

-- One foreign snapshot has at most one extra physical bucket, named
-- by its durable journal. Derive the exclusion from that same snapshot.
-- A stale or incomplete map fails closed. A scalar exclusion also allows
-- postgres_fdw to push the predicate and grouped Page metrics to DB2.
CREATE FUNCTION horizontal.online_exclusion() RETURNS integer
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE j record; expected text; excluded integer:=-1; required bigint;
BEGIN
    SELECT revision INTO STRICT required FROM horizontal.online_control WHERE singleton;
    SELECT * INTO STRICT j FROM horizontal_peer.online_status;
    IF j.revision<required THEN RAISE EXCEPTION 'Older peer snapshot' USING ERRCODE='40001'; END IF;
    IF j.ticket IS NOT NULL AND EXISTS(SELECT FROM horizontal.owners WHERE bucket=j.slot AND node='primary')
    THEN excluded:=j.slot; END IF;
    SELECT md5(string_agg(o.bucket||':'||CASE WHEN o.bucket=excluded THEN j.generation ELSE o.epoch END,
        ',' ORDER BY o.bucket) FILTER(WHERE o.node='db2' OR o.bucket=excluded))
    INTO expected FROM horizontal.owners o LEFT JOIN horizontal.buckets b USING(bucket)
    WHERE o.state='ready' AND o.destination IS NULL AND o.digest IS NULL
        AND ((o.node='primary' AND b.active AND b.epoch=o.epoch) OR (o.node='db2' AND b.bucket IS NULL))
    HAVING count(*)=4096;
    IF NOT FOUND OR j.layout IS DISTINCT FROM expected THEN
        RAISE EXCEPTION 'Incomplete owner map' USING ERRCODE='40001';
    END IF;
    RETURN excluded;
END $$;
REVOKE ALL ON FUNCTION horizontal.online_exclusion() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION horizontal.online_exclusion() TO service_role;

CREATE OR REPLACE VIEW horizontal.all_contacts AS
    SELECT c.*,'primary'::text AS owner_node FROM horizontal.live_contacts c
    UNION ALL SELECT r.*,'db2'::text FROM horizontal_peer.live_contacts r
        WHERE r.bucket<>(SELECT horizontal.online_exclusion());

DO $$
DECLARE rel text; schema_name text; cols text;
BEGIN
    FOREACH rel IN ARRAY horizontal.online_relations() LOOP
        IF rel='contacts' THEN CONTINUE; END IF;
        schema_name:=CASE WHEN rel='contact_interaction_hourly_stats' THEN 'app_private' ELSE 'public' END;
        SELECT string_agg(format('r.%I',attname),',' ORDER BY attnum) INTO STRICT cols
            FROM pg_attribute WHERE attrelid=format('horizontal.live_%I',rel)::regclass AND attnum>0 AND NOT attisdropped;
        EXECUTE format('ALTER FOREIGN TABLE horizontal_peer.%I ADD COLUMN owner_bucket integer','live_'||rel);
        EXECUTE format('CREATE OR REPLACE VIEW %I.%I AS SELECT * FROM (
            SELECT * FROM horizontal.%I UNION ALL SELECT %s FROM horizontal_peer.%I r
            WHERE r.owner_bucket<>(SELECT horizontal.online_exclusion()) %s
            ) v WHERE (SELECT horizontal.assert_layout())',
            schema_name,rel,'live_'||rel,cols,'live_'||rel,
            CASE WHEN rel='outbound_message_events' THEN 'UNION ALL SELECT * FROM horizontal.page_outbound_events' ELSE '' END);
    END LOOP;
END $$;
CREATE OR REPLACE FUNCTION public.tokko_horizontal_page_count(p_page uuid) RETURNS bigint
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE excluded integer:=horizontal.online_exclusion();
BEGIN
    IF p_page IS NULL THEN RAISE EXCEPTION 'Missing Page'; END IF;
    PERFORM horizontal.assert_layout();
    RETURN (SELECT count(*) FROM horizontal.live_contacts WHERE page_id=p_page)
        + CASE WHEN excluded=-1 THEN coalesce((SELECT n FROM horizontal_peer.page_counts WHERE page_id=p_page),0)
            ELSE (SELECT count(*) FROM horizontal_peer.live_contacts WHERE page_id=p_page AND bucket<>excluded) END;
END $$;

CREATE OR REPLACE FUNCTION horizontal.page_activity() RETURNS TABLE(page_id uuid,last_inbound_at timestamptz)
LANGUAGE plpgsql STABLE ROWS 100 SET search_path=pg_catalog AS $$
DECLARE cutoff timestamptz:=now(); excluded integer:=horizontal.online_exclusion();
BEGIN
    PERFORM horizontal.assert_layout();
    RETURN QUERY
    SELECT x.page_id,max(x.last_inbound_at) FROM (
        SELECT c.page_id,max(c.last_inbound_at) last_inbound_at FROM horizontal.live_contacts c
        WHERE c.last_inbound_at<=cutoff GROUP BY c.page_id
        UNION ALL
        SELECT c.page_id,max(c.last_inbound_at) FROM horizontal_peer.live_contacts c
        WHERE c.last_inbound_at<=cutoff AND c.bucket<>excluded GROUP BY c.page_id
    ) x GROUP BY x.page_id;
END $$;
