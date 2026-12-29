-- Install the common section on each owner. Only bucket aggregates cross
-- the existing link. Column sizes estimate live tuple bytes, excluding
-- indexes and free space. The transfer must bound the actual payload too.
CREATE VIEW horizontal.online_inventory AS
WITH people AS (
    SELECT c.bucket,count(*) AS n,sum(pg_column_size(c)) AS bytes
    FROM horizontal.contacts c GROUP BY c.bucket
), details AS (
    SELECT c.bucket,count(*) AS n,sum(d.bytes) AS bytes
    FROM horizontal.contacts c JOIN (
        SELECT r.contact_id,pg_column_size(r) AS bytes FROM horizontal.contact_tags r
        UNION ALL SELECT r.contact_id,pg_column_size(r) FROM horizontal.workflow_automation_states r
        UNION ALL SELECT r.contact_id,pg_column_size(r) FROM horizontal.outbound_message_events r
        UNION ALL SELECT r.contact_id,pg_column_size(r) FROM horizontal.tokko_inquiry_events r
        UNION ALL SELECT r.contact_id,pg_column_size(r) FROM horizontal.campaign_recipients r
        UNION ALL SELECT r.contact_id,pg_column_size(r) FROM horizontal.contact_interaction_hourly_stats r
        UNION ALL SELECT r.contact_id,pg_column_size(r) FROM horizontal.campaign_delivery_failures r
    ) d ON d.contact_id=c.id GROUP BY c.bucket
)
SELECT b.bucket,b.epoch,coalesce(p.n,0) AS contacts,
    coalesce(p.bytes,0)+coalesce(d.bytes,0) AS estimated_bytes,coalesce(p.n,0)+coalesce(d.n,0) AS row_count
FROM horizontal.buckets b LEFT JOIN people p USING(bucket) LEFT JOIN details d USING(bucket)
WHERE b.active;
REVOKE ALL ON horizontal.online_inventory FROM PUBLIC,anon,authenticated,service_role;

-- DB2 ONLY
GRANT SELECT ON horizontal.online_inventory TO tokko_horizontal_link;

-- COORDINATOR ONLY
CREATE FOREIGN TABLE horizontal_peer.online_inventory(
    bucket integer,epoch bigint,contacts bigint,estimated_bytes bigint,row_count bigint
) SERVER tokko_horizontal_store OPTIONS(schema_name 'horizontal',table_name 'online_inventory',updatable 'false');
REVOKE ALL ON horizontal_peer.online_inventory FROM PUBLIC,anon,authenticated,service_role;

-- Decimal MB as in capacity.sql. Two high readings call for expansion.
CREATE FUNCTION horizontal.online_direction(main bigint,peer bigint) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog AS $$
    SELECT CASE WHEN main>=350000000 AND peer BETWEEN 1 AND 349999999 AND main-peer>50000000 THEN 'primary'
                WHEN peer>=350000000 AND main BETWEEN 1 AND 349999999 AND peer-main>50000000 THEN 'db2' END
$$;
REVOKE ALL ON FUNCTION horizontal.online_direction(bigint,bigint) FROM PUBLIC,anon,authenticated,service_role;

-- Alternatives for ONE transfer. Recompute after a move. Do no inventory
-- scans on healthy checks, connectivity incidents or unsafe destinations.
CREATE FUNCTION horizontal.online_candidates(main bigint,peer bigint,skip_count int DEFAULT 0)
RETURNS TABLE(bucket integer,source text,destination text,estimated_bytes bigint,contacts integer)
LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE heavy text:=horizontal.online_direction(main,peer);
BEGIN
    IF heavy IS NULL OR least(main,peer)>=342000000 THEN RETURN; END IF;
    RETURN QUERY
    WITH inventory AS MATERIALIZED (
        SELECT 'primary'::text AS node,i.* FROM horizontal.online_inventory i
        UNION ALL SELECT 'db2',i.* FROM horizontal_peer.online_inventory i
    ), totals AS MATERIALIZED (
        SELECT sum(i.contacts) AS people,sum(i.estimated_bytes) AS bytes,
            sum(CASE WHEN i.node=heavy THEN i.contacts ELSE -i.contacts END) AS people_gap,
            sum(CASE WHEN i.node=heavy THEN i.estimated_bytes ELSE -i.estimated_bytes END) AS byte_gap
        FROM inventory i FULL JOIN horizontal.owners o ON o.bucket=i.bucket
        HAVING count(*)=4096 AND count(DISTINCT i.bucket)=4096
            AND bool_and((o.state='ready' AND o.node=i.node AND o.epoch=i.epoch) IS TRUE)
    ), scored AS (
        SELECT i.bucket,i.contacts,i.estimated_bytes,
            -- Rank by the drop in squared relative imbalance for each
            -- metric. For gap g and load x, g^2-(g-2x)^2 = 4x(g-x).
            -- Scale by both totals squared to avoid rounding nearly tied scores.
            i.estimated_bytes*(t.byte_gap-i.estimated_bytes)*t.people*t.people
                + i.contacts*(t.people_gap-i.contacts)*t.bytes*t.bytes AS improvement
        FROM inventory i CROSS JOIN totals t
        WHERE i.node=heavy AND i.contacts BETWEEN 1 AND 128 AND i.estimated_bytes BETWEEN 1 AND 1000000
            AND i.row_count BETWEEN i.contacts AND 2048 AND least(main,peer)+4*i.estimated_bytes+8000000<=350000000
            -- Deleting tuples may never shrink the database. Require a
            -- smaller live-byte gap too. Accept a larger count gap only
            -- within 1% of the population and with a better joint score.
            AND i.estimated_bytes<t.byte_gap
            AND (i.contacts<t.people_gap OR abs(t.people_gap-2*i.contacts)<=t.people/100)
    )
    SELECT s.bucket,heavy,CASE WHEN heavy='primary' THEN 'db2' ELSE 'primary' END,
        s.estimated_bytes,s.contacts::integer
    FROM scored s WHERE s.improvement>0
    ORDER BY s.improvement DESC,s.bucket LIMIT 8 OFFSET greatest(0,skip_count);
END $$;
REVOKE ALL ON FUNCTION horizontal.online_candidates(bigint,bigint,int) FROM PUBLIC,anon,authenticated,service_role;
