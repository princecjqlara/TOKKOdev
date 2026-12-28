-- DB2. Role can only use the private profile relation, never table owners,
-- public RPC grants for service_role, the scheduler or the directory key.
DO $$
DECLARE role_pw text:=current_setting('tokko.profile_link_secret');
BEGIN
    IF length(role_pw)<40 THEN RAISE EXCEPTION 'Invalid DB2 link'; END IF;
    EXECUTE format('CREATE ROLE tokko_profile_link LOGIN NOINHERIT CONNECTION LIMIT 8 PASSWORD %L',role_pw);
END $$;
GRANT CONNECT ON DATABASE postgres TO tokko_profile_link;
GRANT USAGE ON SCHEMA tokko_store TO tokko_profile_link;
GRANT SELECT,INSERT,DELETE ON tokko_store.contact_profiles TO tokko_profile_link;
