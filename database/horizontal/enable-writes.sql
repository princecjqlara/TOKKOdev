-- DB2. Install only on the empty, authenticated read link. No claim, sender,
-- placement, service role or public API changes occur in either transaction.
DO $guard$
BEGIN
    IF (SELECT array_agg(version ORDER BY version) FROM horizontal.routing_migrations)
            IS DISTINCT FROM ARRAY['20261229_001']
       OR (SELECT max(version) FROM horizontal.schema_migrations) IS DISTINCT FROM '20261229_002'
       OR NOT EXISTS(SELECT FROM tokko_store.identity WHERE node='db2' AND project='loqtapnuzakkpadpdpqn')
       OR EXISTS(SELECT FROM horizontal.buckets)
       OR EXISTS(SELECT FROM horizontal.contacts)
       OR EXISTS(SELECT FROM horizontal.campaign_recipients)
       OR EXISTS(SELECT FROM horizontal.claim_fences)
       OR EXISTS(SELECT FROM horizontal.campaign_gates)
       OR EXISTS(SELECT FROM horizontal.queue_leases)
       OR NOT EXISTS(SELECT FROM pg_roles r WHERE rolname='tokko_horizontal_link'
            AND NOT rolsuper AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolbypassrls AND NOT rolinherit
            AND rolcanlogin AND rolconfig @> ARRAY['default_transaction_read_only=on']
            AND NOT EXISTS(SELECT FROM pg_auth_members m WHERE m.member=r.oid))
    THEN RAISE EXCEPTION 'Unexpected peer baseline'; END IF;
END $guard$;
ALTER ROLE tokko_horizontal_link RESET default_transaction_read_only;
GRANT INSERT ON horizontal.write_batch,horizontal.recipient_batch,horizontal.claim_batch,
    horizontal.write_insight,horizontal.mutate TO tokko_horizontal_link;
INSERT INTO horizontal.routing_migrations(version) VALUES('20261229_002');

-- COORDINATOR ONLY
DO $guard$
DECLARE name text;
BEGIN
    IF (SELECT array_agg(version ORDER BY version) FROM horizontal.routing_migrations)
            IS DISTINCT FROM ARRAY['20261229_001','20261229_002']
       OR (SELECT count(*) FROM horizontal.owners o JOIN horizontal.buckets b USING(bucket,epoch)
            WHERE o.node='primary' AND o.epoch=1 AND o.state='ready' AND b.active)<>4096
       OR NOT EXISTS(SELECT FROM pg_foreign_server WHERE srvname='tokko_horizontal_store'
           AND srvoptions @> ARRAY['host=db.loqtapnuzakkpadpdpqn.supabase.co','port=5432','dbname=postgres',
               'sslmode=verify-full','sslrootcert=/etc/ssl/certs/postgres/ca.crt','updatable=false','truncatable=false'])
       OR (SELECT count(*) FROM pg_user_mappings WHERE srvname='tokko_horizontal_store')<>1
       OR NOT EXISTS(SELECT FROM pg_user_mappings WHERE srvname='tokko_horizontal_store'
            AND usename=current_user AND umoptions @> ARRAY['user=tokko_horizontal_link'])
       OR (SELECT count(*) FROM pg_foreign_table f JOIN pg_class c ON c.oid=f.ftrelid
             JOIN pg_foreign_server s ON s.oid=f.ftserver
             WHERE s.srvname='tokko_horizontal_store' AND c.relnamespace='horizontal_peer'::regnamespace
             AND f.ftoptions @> ARRAY['schema_name=horizontal','table_name='||c.relname])<>13
       OR EXISTS(SELECT FROM horizontal_peer.live_contacts)
    THEN RAISE EXCEPTION 'Unexpected primary baseline'; END IF;
    FOREACH name IN ARRAY ARRAY['write_batch','recipient_batch','claim_batch','write_insight','mutate'] LOOP
        EXECUTE format('ALTER FOREIGN TABLE horizontal_peer.%I OPTIONS (ADD updatable %L)',name,'true');
    END LOOP;
END $guard$;
INSERT INTO horizontal.routing_migrations(version) VALUES('20261229_003');
