-- Primary only, after parents.sql. Keep its validation wrappers and the
-- existing command/receipt protocols. Pin the exact placements selected
-- by each router in the same statement as its bounded contact lookup.
-- The mover takes the conflicting owner lock before opening its peer
-- snapshot. A stale node/epoch drops out on lock recheck and the router's
-- existing full input count check rolls back the entire statement.
DO $pins$
DECLARE
    target regprocedure;
    expected text;
    ddl text;
    original constant text := $old$        )
        SELECT o.node,jsonb_agg(x||jsonb_build_object('bucket',o.bucket,'epoch',o.epoch)) items
        FROM jsonb_array_elements(p_rows) x JOIN scoped c ON c.id=(x->>'contact_id')::uuid
        JOIN horizontal.owners o ON o.bucket=c.bucket AND o.epoch=c.epoch AND o.node=c.owner_node
        WHERE o.state='ready' GROUP BY o.node ORDER BY o.node$old$;
    pinned constant text := $new$        ), pinned AS MATERIALIZED (
            SELECT c.id,o.node,o.bucket,o.epoch
            FROM scoped c JOIN horizontal.owners o
                ON o.bucket=c.bucket AND o.epoch=c.epoch AND o.node=c.owner_node
            WHERE o.state='ready'
            ORDER BY o.bucket FOR SHARE OF o
        )
        SELECT o.node,jsonb_agg(x||jsonb_build_object('bucket',o.bucket,'epoch',o.epoch)) items
        FROM jsonb_array_elements(p_rows) x JOIN pinned o ON o.id=(x->>'contact_id')::uuid
        GROUP BY o.node ORDER BY o.node$new$;
BEGIN
    -- Match the two original bodies from write-coordinator.sql and
    -- recipient-coordinator.sql, ignoring Windows line endings only.
    FOR target,expected IN VALUES
        ('horizontal.tokko_horizontal_upsert_children(text,jsonb,boolean)'::regprocedure,
            'f03bc428e7bae179af95accbe2fabcd5'),
        ('horizontal.apply_routed_recipients(uuid,uuid,jsonb,text)'::regprocedure,
            'a09f3c0d3025dfadbd11b9803d003b29')
    LOOP
        SELECT replace(pg_get_functiondef(oid),chr(13),'') INTO ddl FROM pg_proc
        WHERE oid=target AND md5(replace(prosrc,chr(13),''))=expected;
        IF ddl IS NULL OR strpos(ddl,original)=0 THEN
            RAISE EXCEPTION 'Unexpected placement router %',target;
        END IF;
        -- CREATE OR REPLACE keeps the original owner, ACL and function OID.
        EXECUTE replace(ddl,original,pinned);
    END LOOP;
    REVOKE ALL ON FUNCTION horizontal.tokko_horizontal_upsert_children(text,jsonb,boolean),
        horizontal.apply_routed_recipients(uuid,uuid,jsonb,text)
        FROM PUBLIC,anon,authenticated,service_role;
END $pins$;
