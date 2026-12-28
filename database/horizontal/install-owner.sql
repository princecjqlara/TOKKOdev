-- psql entry point for an empty DB2 owner. Existing profile tables stay
-- online. No bucket is assigned and no role is granted application access.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='15s';
DO $$
BEGIN
    IF (SELECT max(version) FROM tokko_store.schema_migrations) IS DISTINCT FROM '20261228_006'
       OR NOT EXISTS(SELECT FROM tokko_store.identity WHERE node='db2' AND version=1)
       OR to_regnamespace('horizontal') IS NOT NULL
    THEN RAISE EXCEPTION 'Unexpected horizontal owner baseline'; END IF;
END $$;
\ir bootstrap.sql
\ir relations.sql
\ir store.sql
\ir queue.sql
CREATE TABLE horizontal.schema_migrations(version text PRIMARY KEY, installed_at timestamptz DEFAULT now());
INSERT INTO horizontal.schema_migrations(version) VALUES('20261229_001');
REVOKE ALL ON SCHEMA horizontal FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON ALL TABLES IN SCHEMA horizontal FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA horizontal FROM PUBLIC,anon,authenticated,service_role;
DO $$
BEGIN
    IF EXISTS(SELECT FROM horizontal.buckets)
       OR EXISTS(SELECT FROM horizontal.campaign_gates)
       OR EXISTS(SELECT FROM horizontal.contacts)
       OR EXISTS(SELECT FROM unnest(ARRAY['anon','authenticated','service_role']) r
            WHERE has_schema_privilege(r,'horizontal','USAGE'))
    THEN RAISE EXCEPTION 'Unexpected data or permission on new store'; END IF;
END $$;
\if :{?apply_owner}
    \if :apply_owner
        COMMIT;
    \else
        ROLLBACK;
    \endif
\else
    ROLLBACK;
\endif
