-- DB2 only. Full records are immutable. The primary's (id, profile_version)
-- points at the only live version. Unpublished versions never serve reads.
DO $$
BEGIN
    IF (SELECT max(version) FROM tokko_store.schema_migrations) IS DISTINCT FROM '20261228_003'
       OR NOT EXISTS(SELECT FROM tokko_store.identity WHERE node='db2' AND version=1)
    THEN RAISE EXCEPTION 'Check profile store version'; END IF;
END $$;

CREATE TABLE tokko_store.contact_profiles (
    version uuid PRIMARY KEY,
    contact_id uuid NOT NULL,
    page_id uuid NOT NULL,
    psid text NOT NULL CHECK (psid<>''),
    body jsonb NOT NULL,
    written_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (jsonb_typeof(body)='object' AND body ?& ARRAY['id','page_id','psid','name','profile_pic',
        'created_at','updated_at','last_interaction_at','first_interaction_at','last_inbound_at',
        'best_contact_hours','interaction_count','best_contact_hour','best_contact_confidence',
        'tokko_inquiry_origin_mid']),
    CHECK ((body->>'id')::uuid IS NOT DISTINCT FROM contact_id
        AND (body->>'page_id')::uuid IS NOT DISTINCT FROM page_id
        AND (body->>'psid') IS NOT DISTINCT FROM psid
        AND NOT body ? 'profile_version')
);
CREATE INDEX contact_profiles_expiry ON tokko_store.contact_profiles(written_at);
REVOKE ALL ON TABLE tokko_store.contact_profiles FROM PUBLIC,anon,authenticated,service_role;
INSERT INTO tokko_store.schema_migrations(version) VALUES ('20261228_004');
