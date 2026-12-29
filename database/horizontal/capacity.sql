-- DB2 only. Publish one aggregate through the existing restricted TLS link.
DO $$ BEGIN
    IF (SELECT max(version) FROM horizontal.routing_migrations) IS DISTINCT FROM '20261229_004'
        OR NOT EXISTS(SELECT FROM tokko_store.identity WHERE node='db2' AND project='loqtapnuzakkpadpdpqn')
        OR (SELECT count(*) FROM horizontal.buckets WHERE active)<>2048
    THEN RAISE EXCEPTION 'Unexpected storage peer'; END IF;
END $$;
CREATE VIEW horizontal.storage_meter AS SELECT pg_database_size(current_database()) AS bytes;
REVOKE ALL ON horizontal.storage_meter FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT ON horizontal.storage_meter TO tokko_horizontal_link;
INSERT INTO horizontal.routing_migrations(version) VALUES('20261229_005');

-- COORDINATOR ONLY
DO $$ BEGIN
    IF (SELECT max(version) FROM horizontal.routing_migrations) IS DISTINCT FROM '20261229_006'
        OR NOT horizontal.assert_layout()
        OR NOT EXISTS(SELECT FROM pg_foreign_server WHERE srvname='tokko_horizontal_store'
            AND srvoptions @> ARRAY['host=db.loqtapnuzakkpadpdpqn.supabase.co','sslmode=verify-full'])
        OR (SELECT count(*) FROM vault.secrets WHERE name='tokko_vercel_worker_v1')<>1
        OR EXISTS(SELECT FROM cron.job WHERE jobname='tokko-owner-capacity')
    THEN RAISE EXCEPTION 'Unexpected capacity coordinator'; END IF;
END $$;
CREATE FOREIGN TABLE horizontal_peer.storage_meter(bytes bigint)
    SERVER tokko_horizontal_store OPTIONS(schema_name 'horizontal',table_name 'storage_meter',updatable 'false');
REVOKE ALL ON horizontal_peer.storage_meter FROM PUBLIC,anon,authenticated,service_role;

-- One bounded record. Flags identify primary, DB2 or a missing remote reading.
CREATE TABLE horizontal.capacity(
    singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
    checked_at timestamptz NOT NULL,
    primary_bytes bigint NOT NULL CHECK(primary_bytes>0),
    peer_bytes bigint CHECK(peer_bytes>0),
    flags integer NOT NULL,
    incident uuid,
    request_id bigint,
    reviewed_at timestamptz,
    recommendation text
);
REVOKE ALL ON horizontal.capacity FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION horizontal.record_capacity(main bigint,peer bigint) RETURNS integer
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE
    previous horizontal.capacity%ROWTYPE;
    mask integer:=(CASE WHEN main>=350000000 THEN 1 ELSE 0 END)
        + (CASE WHEN peer IS NULL THEN 4 WHEN peer>=350000000 THEN 2 ELSE 0 END);
    token uuid; endpoint text; signing_key text; stamp bigint; request bigint;
BEGIN
    SELECT * INTO previous FROM horizontal.capacity WHERE singleton FOR UPDATE;
    IF mask=previous.flags AND (mask=0 OR previous.reviewed_at IS NOT NULL) THEN
        UPDATE horizontal.capacity SET checked_at=clock_timestamp(),primary_bytes=main,peer_bytes=peer WHERE singleton;
        RETURN mask;
    END IF;
    IF mask<>0 THEN
        token:=gen_random_uuid();
        endpoint:='/api/cron/shard-capacity?check='||token;
        stamp:=floor(extract(epoch FROM clock_timestamp()));
        SELECT decrypted_secret INTO STRICT signing_key FROM vault.decrypted_secrets WHERE name='tokko_vercel_worker_v1';
        request:=net.http_get(url:='https://tokkomessenger.vercel.app'||endpoint,
            headers:=jsonb_build_object('X-Tokko-Time',stamp::text,'X-Tokko-Signature',
                encode(extensions.hmac(stamp::text||':'||endpoint,signing_key,'sha256'),'hex')),
            timeout_milliseconds:=15000);
    END IF;
    INSERT INTO horizontal.capacity(checked_at,primary_bytes,peer_bytes,flags,incident,request_id)
    VALUES(clock_timestamp(),main,peer,mask,token,request)
    ON CONFLICT(singleton) DO UPDATE SET checked_at=excluded.checked_at,primary_bytes=main,peer_bytes=peer,
        flags=mask,incident=token,request_id=request,reviewed_at=NULL,recommendation=NULL;
    RETURN mask;
END $$;
REVOKE ALL ON FUNCTION horizontal.record_capacity(bigint,bigint) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION horizontal.check_capacity() RETURNS integer
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE remote_bytes bigint;
BEGIN
    IF NOT pg_try_advisory_xact_lock(hashtextextended('tokko.capacity',0)) THEN RETURN NULL; END IF;
    BEGIN
        SELECT bytes INTO STRICT remote_bytes FROM horizontal_peer.storage_meter;
        IF remote_bytes<=0 THEN remote_bytes:=NULL; END IF;
    EXCEPTION WHEN OTHERS THEN remote_bytes:=NULL;
    END;
    RETURN horizontal.record_capacity(pg_database_size(current_database()),remote_bytes);
END $$;
REVOKE ALL ON FUNCTION horizontal.check_capacity() FROM PUBLIC,anon,authenticated,service_role;

-- A stale or replayed callback never changes an incident. Do not start a
-- relocation, pause writers, or invoke campaign workers from this handler.
CREATE FUNCTION public.tokko_review_capacity(p_check uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
    UPDATE horizontal.capacity SET reviewed_at=clock_timestamp(),recommendation=CASE
        WHEN (flags & 4)<>0 THEN 'connectivity'
        WHEN flags=3 THEN 'expand'
        WHEN EXISTS(SELECT FROM horizontal.dispatch_holds)
            OR EXISTS(SELECT FROM public.pages WHERE campaign_delivery_lease_until>now() OR messaging_auto_tag_lease_until>now())
            OR EXISTS(SELECT FROM public.page_contact_imports WHERE lease_until>now())
            OR EXISTS(SELECT FROM public.page_sync_leases WHERE expires_at>now())
            OR EXISTS(SELECT FROM public.campaigns WHERE status IN ('sending','scheduled') OR loop_status='active')
            THEN 'busy'
        ELSE 'review'
        END
    WHERE singleton AND flags<>0 AND incident=p_check AND reviewed_at IS NULL;
    RETURN FOUND;
END $$;
CREATE FUNCTION public.tokko_capacity_status() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
    SELECT jsonb_build_object('checkedAt',checked_at,'flags',flags,'recommendation',recommendation,
        'primaryBytes',primary_bytes,'db2Bytes',peer_bytes)
    FROM horizontal.capacity WHERE singleton
$$;
REVOKE ALL ON FUNCTION public.tokko_review_capacity(uuid),public.tokko_capacity_status() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tokko_review_capacity(uuid),public.tokko_capacity_status() TO service_role;

DO $$ DECLARE task bigint;
BEGIN
    SELECT cron.schedule('tokko-owner-capacity','22 */4 * * *','SELECT horizontal.check_capacity()') INTO task;
    PERFORM cron.alter_job(task,active:=false);
END $$;
INSERT INTO horizontal.routing_migrations(version) VALUES('20261229_007');
NOTIFY pgrst,'reload schema';
