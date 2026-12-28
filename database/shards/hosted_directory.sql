-- Primary only. Requires the registered DB2 layout and hosted_store.sql on DB2.
DO $$
BEGIN
    IF (SELECT max(version) FROM app_private.schema_migrations) IS DISTINCT FROM '20261219_001'
       OR NOT EXISTS(SELECT FROM app_private.schema_migrations WHERE version='20261216_002')
       OR NOT EXISTS(SELECT FROM app_private.shard_progress WHERE mode='directory' AND indexing)
       OR (SELECT count(*) FROM app_private.shard_registry)<>1
       OR NOT EXISTS(SELECT FROM app_private.shard_registry WHERE node='db2' AND project ~ '^[a-z0-9]{20}$')
       OR (SELECT count(*) FROM vault.secrets WHERE name IN ('tokko_directory_channel_v1','tokko_directory_public'))<>2
       OR EXISTS(SELECT FROM cron.job WHERE jobname='tokko-db2-directory')
    THEN RAISE EXCEPTION 'Review primary DB2 prerequisites'; END IF;
END $$;
CREATE SCHEMA tokko_operator;
REVOKE ALL ON SCHEMA tokko_operator FROM PUBLIC,anon,authenticated,service_role;
CREATE TABLE tokko_operator.state (
    singleton boolean PRIMARY KEY DEFAULT TRUE CHECK(singleton),
    layout text NOT NULL, project text NOT NULL CHECK(project ~ '^[a-z0-9]{20}$'),
    activated boolean NOT NULL DEFAULT false, last_ok timestamptz, last_status text,
    refreshed bigint NOT NULL DEFAULT 0, next_split_check timestamptz NOT NULL DEFAULT now(),
    store_bytes bigint, retry_after timestamptz, failures integer NOT NULL DEFAULT 0
);
INSERT INTO tokko_operator.state(layout,project,activated)
SELECT p.layout,r.project,pg_database_size(current_database())>=350000000
    OR EXISTS(SELECT FROM app_private.shard_directory)
FROM app_private.shard_progress p CROSS JOIN app_private.shard_registry r WHERE r.node='db2';
CREATE TABLE tokko_operator.pending (
    singleton boolean PRIMARY KEY DEFAULT TRUE CHECK(singleton), request bigint NOT NULL,
    nonce uuid NOT NULL, sent timestamptz NOT NULL DEFAULT clock_timestamp(), gen bigint NOT NULL,
    page uuid, manifest jsonb, expected jsonb, dirty bigint[], due text[]
);

CREATE FUNCTION tokko_operator.receive(k text) RETURNS boolean
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE work tokko_operator.pending; res net._http_response; outer_json jsonb; reply jsonb;
    signed text; n integer:=0; bytes bigint; failed boolean:=false;
BEGIN
    SELECT * INTO work FROM tokko_operator.pending;
    IF NOT FOUND THEN RETURN true; END IF;
    SELECT * INTO res FROM net._http_response WHERE id=work.request;
    IF NOT FOUND AND work.sent>now()-interval '6 minutes' THEN RETURN false; END IF;
    BEGIN
        IF res.status_code IS DISTINCT FROM 200 OR work.sent<now()-interval '10 minutes'
           OR octet_length(res.content)>20000 THEN RAISE EXCEPTION 'Retry'; END IF;
        outer_json:=res.content::jsonb;
        signed:=outer_json->>'receipt';
        IF signed IS NULL OR extensions.hmac(signed,'reply:'||k,'sha256')
            IS DISTINCT FROM decode(outer_json->>'mac','hex') THEN RAISE EXCEPTION 'Invalid receipt'; END IF;
        reply:=signed::jsonb;
        bytes:=(reply->>'bytes')::bigint;
        IF (reply->>'nonce')::uuid IS DISTINCT FROM work.nonce OR coalesce(bytes,0)<=0 THEN
            RAISE EXCEPTION 'Wrong receipt'; END IF;
        DELETE FROM app_private.shard_retired WHERE node='db2' AND token=ANY(work.due) AND eligible_at<=now();
        IF bytes<420000000 AND work.page IS NOT NULL THEN
            IF (reply->'digests') IS DISTINCT FROM work.expected THEN RAISE EXCEPTION 'Verification failed'; END IF;
            UPDATE app_private.shard_progress SET generation=generation+1,last_run=now()
                WHERE generation=work.gen AND mode='directory' AND indexing AND layout=(SELECT layout FROM tokko_operator.state);
            IF NOT FOUND THEN RAISE EXCEPTION 'Layout changed'; END IF;
            DELETE FROM app_private.shard_retired r USING jsonb_to_recordset(work.manifest) b(token text)
                WHERE r.node='db2' AND r.token=b.token AND r.eligible_at>clock_timestamp();
            GET DIAGNOSTICS n=ROW_COUNT;
            IF n<>jsonb_array_length(work.manifest) THEN RAISE EXCEPTION 'Reservation expired'; END IF;
            INSERT INTO app_private.shard_directory(page_id,bucket,node,token,total)
                SELECT work.page,bucket,'db2',token,total FROM jsonb_to_recordset(work.manifest)
                    AS b(bucket integer,token text,total integer)
                ON CONFLICT(page_id,bucket) DO UPDATE SET node='db2',token=excluded.token,total=excluded.total;
            DELETE FROM app_private.shard_dirty WHERE id=ANY(work.dirty);
        END IF;
        UPDATE tokko_operator.state SET last_ok=clock_timestamp(),refreshed=refreshed+n,store_bytes=bytes,
            last_status=CASE WHEN bytes>=420000000 THEN 'capacity-hold' ELSE 'verified' END,failures=0,
            retry_after=CASE WHEN bytes>=420000000 THEN now()+interval '1 hour' END;
    EXCEPTION WHEN OTHERS THEN
        failed:=true;
        UPDATE tokko_operator.state SET last_status='retry-'||coalesce(res.status_code::text,'timeout')||'-'||SQLSTATE,
            failures=failures+1,retry_after=now()+interval '2 minutes'*power(2,least(5,failures));
    END;
    DELETE FROM tokko_operator.pending;
    RETURN NOT failed;
END $$;

CREATE FUNCTION tokko_operator.tick() RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog SET lock_timeout='750ms' AS $$
DECLARE s tokko_operator.state; gen bigint; pg uuid; slots integer[]; due text[]; added integer;
    dirty_ids bigint[]; blocks jsonb:='[]'; expected jsonb:='{}'; manifest jsonb:='[]';
    k text; pub text; box text; req bigint; nonce uuid:=gen_random_uuid(); size_bytes bigint;
BEGIN
    IF NOT pg_try_advisory_xact_lock(hashtextextended('tokko.shards.auto',0)) THEN RETURN; END IF;
    SELECT * INTO STRICT s FROM tokko_operator.state;
    IF s.retry_after>now() OR NOT EXISTS(SELECT FROM app_private.shard_registry WHERE node='db2' AND project=s.project)
        OR NOT EXISTS(SELECT FROM app_private.shard_progress WHERE mode='directory' AND indexing AND layout=s.layout)
        THEN RETURN; END IF;
    IF EXISTS(SELECT FROM tokko_operator.pending) THEN
        SELECT decrypted_secret INTO STRICT k FROM vault.decrypted_secrets WHERE name='tokko_directory_channel_v1';
        IF NOT tokko_operator.receive(k) THEN RETURN; END IF;
        SELECT * INTO STRICT s FROM tokko_operator.state;
        IF s.retry_after>now() THEN RETURN; END IF;
    END IF;
    IF s.activated AND s.next_split_check>now() AND s.last_ok>now()-interval '12 hours'
        AND NOT EXISTS(SELECT FROM app_private.shard_dirty)
        AND NOT EXISTS(SELECT FROM app_private.shard_retired WHERE node='db2' AND eligible_at<=now())
        AND (SELECT count(*) FROM app_private.shard_directory)=(SELECT count(*)*256 FROM app_private.shard_split_pages)
        THEN RETURN; END IF;
    size_bytes:=pg_database_size(current_database());
    IF NOT s.activated THEN
        IF size_bytes<350000000 THEN RETURN; END IF;
        UPDATE tokko_operator.state SET activated=true;
    END IF;
    IF s.next_split_check<=now() THEN
        INSERT INTO app_private.shard_split_pages(page_id)
            SELECT page_id FROM public.contacts GROUP BY page_id HAVING count(*)>=10000 ON CONFLICT DO NOTHING;
        GET DIAGNOSTICS added=ROW_COUNT;
        IF added>0 THEN LOCK TABLE public.contacts IN SHARE MODE; END IF;
        UPDATE tokko_operator.state SET next_split_check=now()+interval '1 day';
    END IF;
    SELECT generation INTO STRICT gen FROM app_private.shard_progress WHERE mode='directory' AND layout=s.layout;
    SELECT array_agg(token) INTO due FROM (SELECT token FROM app_private.shard_retired
        WHERE node='db2' AND eligible_at<=now() ORDER BY eligible_at LIMIT 100) d;
    WITH work AS (
        SELECT p.page_id,b.bucket,d.node IS NULL AS missing,
            (SELECT min(x.id) FROM app_private.shard_dirty x WHERE x.page_id=p.page_id AND x.bucket=b.bucket) AS oldest
        FROM app_private.shard_split_pages p CROSS JOIN generate_series(0,255) b(bucket)
        LEFT JOIN app_private.shard_directory d ON d.page_id=p.page_id AND d.bucket=b.bucket
    ), chosen AS (
        SELECT page_id FROM work WHERE missing OR oldest IS NOT NULL ORDER BY missing DESC,oldest,page_id LIMIT 1
    )
    SELECT w.page_id,array_agg(w.bucket) INTO pg,slots FROM (
        SELECT * FROM work WHERE page_id=(SELECT page_id FROM chosen) AND (missing OR oldest IS NOT NULL)
        ORDER BY missing DESC,oldest,bucket LIMIT 32
    ) w GROUP BY w.page_id;
    IF pg IS NULL AND due IS NULL AND s.last_ok>now()-interval '12 hours' THEN RETURN; END IF;
    IF size_bytes>=475000000 THEN
        UPDATE tokko_operator.state SET last_status='primary-capacity-hold',retry_after=now()+interval '1 hour'; RETURN;
    END IF;
    IF pg IS NOT NULL THEN
        SELECT array_agg(id) INTO dirty_ids FROM app_private.shard_dirty WHERE page_id=pg AND bucket=ANY(slots);
        WITH contacts AS (
            SELECT id,name,app_private.shard_bucket(page_id,psid) AS bucket,
                coalesce((extract(epoch FROM last_interaction_at)*1000000)::bigint::text,'-9223372036854775808') AS stamp
            FROM public.contacts WHERE page_id=pg
        ), groups AS MATERIALIZED (
            SELECT t.bucket,translate(encode(extensions.gen_random_bytes(16),'base64'),'+/=','-_') AS token,
                coalesce(jsonb_agg(jsonb_build_object('id',c.id,'name',c.name,'stamp',c.stamp)
                    ORDER BY c.id) FILTER(WHERE c.id IS NOT NULL),'[]') AS entries
            FROM unnest(slots) AS t(bucket) LEFT JOIN contacts c USING(bucket) GROUP BY t.bucket
        )
        SELECT jsonb_agg(jsonb_build_object('token',token,'entries',entries)),
            jsonb_object_agg(token,encode(sha256(convert_to(entries::text,'UTF8')),'hex')),
            jsonb_agg(jsonb_build_object('bucket',bucket,'token',token,'total',jsonb_array_length(entries)))
        INTO blocks,expected,manifest FROM groups;
        INSERT INTO app_private.shard_retired(node,token,eligible_at)
            SELECT 'db2',b.token,now()+interval '15 minutes' FROM jsonb_to_recordset(manifest) b(token text);
    END IF;
    SELECT decrypted_secret INTO STRICT k FROM vault.decrypted_secrets WHERE name='tokko_directory_channel_v1';
    SELECT decrypted_secret INTO STRICT pub FROM vault.decrypted_secrets WHERE name='tokko_directory_public';
    IF left(pub,15)<>'sb_publishable_' THEN RAISE EXCEPTION 'Expected publishable key'; END IF;
    box:=encode(extensions.pgp_sym_encrypt(jsonb_build_object('nonce',nonce,'project',s.project,
        'expiry',clock_timestamp()+interval '5 minutes','page',pg,'blocks',blocks,'due',coalesce(due,'{}'))::text,
        'box:'||k,'cipher-algo=aes256,compress-algo=1'),'base64');
    IF octet_length(box)>6000000 THEN RAISE EXCEPTION 'Oversized batch'; END IF;
    req:=net.http_post(url:='https://'||s.project||'.supabase.co/rest/v1/rpc/tokko_directory_sync',
        headers:=jsonb_build_object('apikey',pub,'Content-Type','application/json'),
        body:=jsonb_build_object('p_box',box,'p_mac',encode(extensions.hmac(box,'request:'||k,'sha256'),'hex')),
        timeout_milliseconds:=20000);
    INSERT INTO tokko_operator.pending(request,nonce,gen,page,manifest,expected,dirty,due)
        VALUES(req,nonce,gen,pg,manifest,expected,dirty_ids,due);
END $$;
REVOKE ALL ON ALL TABLES IN SCHEMA tokko_operator FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON ALL ROUTINES IN SCHEMA tokko_operator FROM PUBLIC,anon,authenticated,service_role;
INSERT INTO app_private.schema_migrations(version,description)
VALUES ('20261228_001','Hosted DB2 directory refresh and verified version collection');
SELECT cron.schedule('tokko-db2-directory','*/2 * * * *','SELECT tokko_operator.tick()');
