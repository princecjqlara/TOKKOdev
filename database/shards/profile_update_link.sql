-- Primary. Use the existing restricted and certificate-verified connection.
CREATE FOREIGN TABLE tokko_operator.remote_updates(payload jsonb)
SERVER tokko_profile_store OPTIONS (schema_name 'tokko_store',table_name 'profile_updates');
REVOKE ALL ON TABLE tokko_operator.remote_updates FROM PUBLIC,anon,authenticated,service_role;
