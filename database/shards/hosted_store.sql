-- DB2 only. Anonymous transport, authenticated encrypted bulk requests.
DO $$
BEGIN
    IF (SELECT max(version) FROM tokko_store.schema_migrations) IS DISTINCT FROM '20261228_001'
       OR NOT EXISTS (SELECT FROM vault.secrets WHERE name='tokko_directory_channel_v1')
    THEN RAISE EXCEPTION 'Check store baseline'; END IF;
END $$;
CREATE TABLE tokko_store.directory_receipts (
    nonce uuid PRIMARY KEY, valid_until timestamptz NOT NULL, receipt jsonb NOT NULL
);
REVOKE ALL ON tokko_store.directory_receipts FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.tokko_directory_sync(p_box text,p_mac text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE k text; payload jsonb; request_id uuid; expiry timestamptz; digests jsonb:='{}';
    answer jsonb; signed text; n integer; bytes bigint;
BEGIN
    IF p_box IS NULL OR octet_length(p_box)>6000000 OR length(p_mac) IS DISTINCT FROM 64
        THEN RAISE EXCEPTION 'Invalid request'; END IF;
    SELECT decrypted_secret INTO STRICT k FROM vault.decrypted_secrets WHERE name='tokko_directory_channel_v1';
    IF extensions.hmac(p_box,'request:'||k,'sha256') IS DISTINCT FROM decode(p_mac,'hex')
        THEN RAISE EXCEPTION 'Invalid request'; END IF;
    payload:=extensions.pgp_sym_decrypt(decode(p_box,'base64'),'box:'||k)::jsonb;
    PERFORM tokko_store.guard('db2',payload->>'project');
    request_id:=(payload->>'nonce')::uuid;
    expiry:=(payload->>'expiry')::timestamptz;
    IF expiry IS NULL OR expiry<=clock_timestamp() OR expiry>clock_timestamp()+interval '10 minutes'
       OR request_id IS NULL THEN RAISE EXCEPTION 'Expired request'; END IF;
    DELETE FROM tokko_store.directory_receipts WHERE valid_until<now()-interval '1 hour';
    -- A duplicate cannot reinsert expired versions or repeat a delete.
    INSERT INTO tokko_store.directory_receipts VALUES(request_id,expiry,'{}') ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN
        RETURN (SELECT receipt FROM tokko_store.directory_receipts WHERE nonce=request_id);
    END IF;
    IF jsonb_array_length(payload->'due')>100 THEN RAISE EXCEPTION 'Oversize collection'; END IF;
    DELETE FROM tokko_store.directory WHERE token IN (SELECT jsonb_array_elements_text(payload->'due'));
    GET DIAGNOSTICS n=ROW_COUNT;
    bytes:=pg_database_size(current_database());
    IF bytes<420000000 AND jsonb_array_length(payload->'blocks')>0 THEN
        digests:=public.tokko_shard_index_batch('db2',payload->>'project',(payload->>'page')::uuid,payload->'blocks');
    END IF;
    signed:=jsonb_build_object('nonce',request_id,'digests',digests,'removed',n,'bytes',bytes)::text;
    answer:=jsonb_build_object('receipt',signed,'mac',encode(extensions.hmac(signed,'reply:'||k,'sha256'),'hex'));
    UPDATE tokko_store.directory_receipts SET receipt=answer WHERE nonce=request_id;
    RETURN answer;
EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'Directory request rejected';
END $$;
REVOKE ALL ON FUNCTION public.tokko_directory_sync(text,text) FROM PUBLIC,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.tokko_directory_sync(text,text) TO anon;
INSERT INTO tokko_store.schema_migrations(version) VALUES('20261228_002');
NOTIFY pgrst,'reload schema';
