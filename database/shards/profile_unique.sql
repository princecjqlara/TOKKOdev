-- DB2. Fail on conflicting history. Never pick a winner or delete a record.
DO $$
BEGIN
    IF (SELECT max(version) FROM tokko_store.schema_migrations) IS DISTINCT FROM '20261228_005'
       OR NOT EXISTS(SELECT FROM tokko_store.identity WHERE node='db2' AND version=1)
    THEN RAISE EXCEPTION 'Unexpected DB2 baseline'; END IF;
END $$;
ALTER TABLE tokko_store.contact_profiles
    ADD CONSTRAINT profile_one_contact UNIQUE(contact_id),
    ADD CONSTRAINT profile_one_identity UNIQUE(page_id,psid);

-- The FDW role can submit a bounded batch, but cannot UPDATE arbitrary
-- columns. The trigger consumes it in the same transaction. No history rows.
CREATE TABLE tokko_store.profile_updates(payload jsonb NOT NULL);
REVOKE ALL ON TABLE tokko_store.profile_updates FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION tokko_store.apply_profile_updates() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE n int;
BEGIN
    IF jsonb_typeof(NEW.payload) IS DISTINCT FROM 'array'
        OR jsonb_array_length(NEW.payload) NOT BETWEEN 1 AND 500
    THEN RAISE EXCEPTION 'Invalid edit batch'; END IF;
    UPDATE tokko_store.contact_profiles p
        SET body=p.body||e.patch,written_at=clock_timestamp()
        FROM jsonb_to_recordset(NEW.payload) AS e(version uuid,patch jsonb)
        WHERE p.version=e.version AND p.contact_id=(e.patch->>'id')::uuid
          AND p.page_id=(e.patch->>'page_id')::uuid AND p.psid=e.patch->>'psid'
          AND NOT e.patch ?| ARRAY['profile_pending','profile_version'];
    GET DIAGNOSTICS n=ROW_COUNT;
    IF n<>jsonb_array_length(NEW.payload) THEN RAISE EXCEPTION 'Profile edit mismatch'; END IF;
    RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION tokko_store.apply_profile_updates() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER consume_updates BEFORE INSERT ON tokko_store.profile_updates
    FOR EACH ROW EXECUTE FUNCTION tokko_store.apply_profile_updates();
GRANT INSERT ON tokko_store.profile_updates TO tokko_profile_link;
INSERT INTO tokko_store.schema_migrations(version) VALUES ('20261228_006');
