-- Split at the coordinator marker. Apply each half in its own transaction,
-- after the eight live views and five command views exist on both owners.
-- Bind a fresh random tokko.horizontal_link_secret with set_config(...,true)
-- on both sides. Do not reuse a profile, service or administrator credential.
-- DB2 only. No grants to the application or access to the underlying tables.
DO $owner$
DECLARE secret text:=current_setting('tokko.horizontal_link_secret',true);
BEGIN
    IF NOT EXISTS(SELECT FROM tokko_store.identity WHERE node='db2' AND version=1
        AND project ~ '^[a-z0-9]{20}$' AND project<>'ucirfbweulbvjxmvtiox')
        OR coalesce(length(secret),0)<40 OR secret~'[[:space:]]'
    THEN RAISE EXCEPTION 'Invalid horizontal owner or link secret'; END IF;
    BEGIN
        SET LOCAL password_encryption='scram-sha-256';
        EXECUTE format('CREATE ROLE tokko_horizontal_link LOGIN NOINHERIT CONNECTION LIMIT 8 PASSWORD %L',secret);
    EXCEPTION WHEN OTHERS THEN
        RAISE EXCEPTION 'Could not create dedicated horizontal link role';
    END;
END $owner$;
GRANT CONNECT ON DATABASE postgres TO tokko_horizontal_link;
GRANT USAGE ON SCHEMA horizontal TO tokko_horizontal_link;
GRANT SELECT ON horizontal.live_contacts,horizontal.live_contact_tags,horizontal.live_workflow_automation_states,
    horizontal.live_campaign_recipients,horizontal.live_campaign_delivery_failures,
    horizontal.live_contact_interaction_hourly_stats,horizontal.live_tokko_inquiry_events,
    horizontal.live_outbound_message_events TO tokko_horizontal_link;
GRANT SELECT,INSERT ON horizontal.write_batch,horizontal.recipient_batch,horizontal.claim_batch,
    horizontal.write_insight,horizontal.mutate TO tokko_horizontal_link;
DO $check$
BEGIN
    IF EXISTS(SELECT FROM pg_class c WHERE c.relnamespace='horizontal'::regnamespace
            AND c.relkind IN ('r','v','m','f','p') AND (
                (c.relkind<>'v' AND has_table_privilege('tokko_horizontal_link',c.oid,'SELECT,INSERT'))
                OR has_table_privilege('tokko_horizontal_link',c.oid,'UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')))
        OR (SELECT count(*) FROM pg_class c WHERE c.relnamespace='horizontal'::regnamespace
            AND c.relkind='v' AND has_table_privilege('tokko_horizontal_link',c.oid,'SELECT'))<>13
        OR (SELECT count(*) FROM pg_class c WHERE c.relnamespace='horizontal'::regnamespace
            AND c.relkind='v' AND has_table_privilege('tokko_horizontal_link',c.oid,'INSERT'))<>5
        OR EXISTS(SELECT FROM pg_proc p WHERE p.pronamespace='horizontal'::regnamespace
            AND p.proname<>'bucket_for' AND has_function_privilege('tokko_horizontal_link',p.oid,'EXECUTE'))
    THEN RAISE EXCEPTION 'Unexpected horizontal link privileges'; END IF;
END $check$;

-- COORDINATOR ONLY
-- Cross-check the registered DB2 project against the existing verified
-- profile link. No caller-supplied host, port, user or CA path is accepted.
DO $link$
DECLARE ref text; secret text:=current_setting('tokko.horizontal_link_secret',true);
BEGIN
    SELECT project INTO STRICT ref FROM app_private.shard_registry WHERE node='db2';
    IF ref IS NULL OR ref !~ '^[a-z0-9]{20}$' OR ref='ucirfbweulbvjxmvtiox'
       OR coalesce(length(secret),0)<40 OR secret~'[[:space:]]'
       OR NOT EXISTS(SELECT FROM pg_foreign_server s JOIN pg_foreign_data_wrapper w ON w.oid=s.srvfdw
           WHERE s.srvname='tokko_profile_store' AND w.fdwname='postgres_fdw'
           AND s.srvoptions @> ARRAY['host=db.'||ref||'.supabase.co','port=5432','dbname=postgres',
               'sslmode=verify-full','sslrootcert=/etc/ssl/certs/postgres/ca.crt'])
    THEN RAISE EXCEPTION 'Unverified horizontal owner or invalid link secret'; END IF;
    EXECUTE format($ddl$CREATE SERVER tokko_horizontal_store FOREIGN DATA WRAPPER postgres_fdw
        OPTIONS(host %L,port '5432',dbname 'postgres',sslmode 'verify-full',
          sslrootcert '/etc/ssl/certs/postgres/ca.crt',connect_timeout '6',fetch_size '500',
          updatable 'false',truncatable 'false',keep_connections 'false')$ddl$,'db.'||ref||'.supabase.co');
    REVOKE ALL ON FOREIGN SERVER tokko_horizontal_store FROM PUBLIC,anon,authenticated,service_role;
    BEGIN
        EXECUTE format('CREATE USER MAPPING FOR CURRENT_USER SERVER tokko_horizontal_store OPTIONS (user %L,password %L)',
            'tokko_horizontal_link',secret);
    EXCEPTION WHEN OTHERS THEN
        RAISE EXCEPTION 'Could not create dedicated horizontal user mapping';
    END;
END $link$;
CREATE SCHEMA horizontal_peer;
REVOKE ALL ON SCHEMA horizontal_peer FROM PUBLIC,anon,authenticated,service_role;
IMPORT FOREIGN SCHEMA horizontal LIMIT TO (
    live_contacts,live_contact_tags,live_workflow_automation_states,live_campaign_recipients,
    live_campaign_delivery_failures,live_contact_interaction_hourly_stats,live_tokko_inquiry_events,
    live_outbound_message_events,write_batch,recipient_batch,claim_batch,write_insight,mutate
) FROM SERVER tokko_horizontal_store INTO horizontal_peer;
REVOKE ALL ON ALL TABLES IN SCHEMA horizontal_peer FROM PUBLIC,anon,authenticated,service_role;
DO $verify$
DECLARE r record; n int:=0;
BEGIN
    FOR r IN SELECT c.relname,c.oid AS peer,l.oid AS local_view FROM pg_class c
        JOIN pg_class l ON l.relname=c.relname AND l.relnamespace='horizontal'::regnamespace AND l.relkind='v'
        WHERE c.relnamespace='horizontal_peer'::regnamespace AND c.relkind='f'
    LOOP
        IF (SELECT array_agg((attname,atttypid,atttypmod,attcollation)::text ORDER BY attnum)
            FROM pg_attribute WHERE attrelid=r.peer AND attnum>0 AND NOT attisdropped)
            IS DISTINCT FROM
           (SELECT array_agg((attname,atttypid,atttypmod,attcollation)::text ORDER BY attnum)
            FROM pg_attribute WHERE attrelid=r.local_view AND attnum>0 AND NOT attisdropped)
        THEN RAISE EXCEPTION 'Horizontal view layout mismatch for %',r.relname; END IF;
        IF r.relname IN ('write_batch','recipient_batch','claim_batch','write_insight','mutate') THEN
            EXECUTE format('ALTER FOREIGN TABLE horizontal_peer.%I OPTIONS (ADD updatable %L)',r.relname,'true');
        END IF;
        n:=n+1;
    END LOOP;
    IF n<>13 THEN RAISE EXCEPTION 'Missing horizontal peer views'; END IF;
END $verify$;
