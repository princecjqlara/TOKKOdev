-- Transaction-local settings are bound by the installer. Never put a
-- database administrator password or the DB2 service key in a mapping.
CREATE EXTENSION postgres_fdw WITH SCHEMA extensions;
DO $$
DECLARE ref text; role_pw text:=current_setting('tokko.profile_link_secret');
BEGIN
    SELECT project INTO STRICT ref FROM app_private.shard_registry WHERE node='db2';
    IF ref !~ '^[a-z0-9]{20}$' OR ref='ucirfbweulbvjxmvtiox' OR length(role_pw)<40 THEN
        RAISE EXCEPTION 'Invalid DB2 link'; END IF;
    EXECUTE format($ddl$CREATE SERVER tokko_profile_store FOREIGN DATA WRAPPER postgres_fdw
        OPTIONS(host %L,port '5432',dbname 'postgres',sslmode 'verify-full',
          sslrootcert '/etc/ssl/certs/postgres/ca.crt',connect_timeout '6',fetch_size '500',
          batch_size '250',keep_connections 'false')$ddl$,'db.'||ref||'.supabase.co');
    REVOKE ALL ON FOREIGN SERVER tokko_profile_store FROM PUBLIC,anon,authenticated,service_role;
    EXECUTE format('CREATE USER MAPPING FOR CURRENT_USER SERVER tokko_profile_store OPTIONS (user %L,password %L)',
        'tokko_profile_link',role_pw);
END $$;
CREATE FOREIGN TABLE tokko_operator.remote_profiles (
    version uuid, contact_id uuid, page_id uuid, psid text, body jsonb, written_at timestamptz DEFAULT clock_timestamp()
) SERVER tokko_profile_store OPTIONS (schema_name 'tokko_store',table_name 'contact_profiles');
REVOKE ALL ON TABLE tokko_operator.remote_profiles FROM PUBLIC,anon,authenticated,service_role;
