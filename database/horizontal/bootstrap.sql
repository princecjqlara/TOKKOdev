-- Private schema for a new generation of owners. Never rename or drop public tables.
CREATE SCHEMA horizontal;
REVOKE ALL ON SCHEMA horizontal FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA horizontal REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
CREATE TABLE horizontal.buckets (
    bucket integer PRIMARY KEY CHECK(bucket BETWEEN 0 AND 4095),
    epoch bigint NOT NULL CHECK(epoch>0),
    active boolean NOT NULL DEFAULT false
);

CREATE FUNCTION horizontal.bucket_for(page_id uuid,psid text) RETURNS integer
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path=pg_catalog AS $$
    SELECT ('x'||substr(md5(page_id::text||':'||psid),1,3))::bit(12)::integer
$$;
