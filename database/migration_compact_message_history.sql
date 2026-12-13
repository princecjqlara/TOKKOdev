-- Run before switching the export readers. No outbound rows move in this step.
BEGIN;
SET LOCAL lock_timeout = '750ms';
SET LOCAL statement_timeout = '30s';
DO $guard$
BEGIN
    IF NOT EXISTS (SELECT FROM app_private.schema_migrations WHERE version='20261213_002')
       OR EXISTS (SELECT FROM app_private.schema_migrations WHERE version='20261214_001')
       OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid='public.record_tokko_inquiry_events(uuid,uuid,jsonb,boolean)'::regprocedure)
           IS DISTINCT FROM 'ef5776b61b42abf01c8fed41ca4971d2'
       OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid='public.messaging_scan_checkpoint(uuid,uuid,text,jsonb)'::regprocedure)
           IS DISTINCT FROM '5acbaacb1c349b93770dab8721738ba7' THEN
        RAISE EXCEPTION 'Review installed inquiry migrations before changing message keys';
    END IF;
END;
$guard$;

-- Store shared export fields once per group. Keep the two parallel arrays
-- small enough to avoid TOAST. Contact keys are bound to one message, so
-- they cannot be used as a directory of contacts after contact deletion.
CREATE TABLE app_private.campaign_message_blocks (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    page_id uuid NOT NULL REFERENCES public.pages ON DELETE CASCADE,
    bucket smallint NOT NULL CHECK (bucket BETWEEN 0 AND 63),
    source_id uuid,
    source_name text,
    actor_user_id uuid REFERENCES public.users ON DELETE SET NULL,
    actor_name text,
    message_kind text,
    latest_created_at timestamptz NOT NULL,
    message_keys uuid[] NOT NULL,
    contact_keys uuid[] NOT NULL,
    CHECK (cardinality(message_keys) BETWEEN 1 AND 40 AND cardinality(message_keys)=cardinality(contact_keys))
);
CREATE INDEX campaign_message_lookup ON app_private.campaign_message_blocks(page_id,bucket);
CREATE INDEX campaign_message_expiry ON app_private.campaign_message_blocks(latest_created_at);
REVOKE ALL ON app_private.campaign_message_blocks FROM PUBLIC,anon,authenticated;

-- A UUID is used only as a fixed-width 128-bit container. The raw provider
-- ID for an export always comes from the authorized Messenger read.
CREATE FUNCTION app_private.message_key(mid text) RETURNS uuid
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path=pg_catalog AS $$
    SELECT encode(substr(sha256(convert_to(mid,'UTF8')),1,16),'hex')::uuid
$$;
CREATE FUNCTION app_private.message_bucket(k uuid) RETURNS smallint
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT (get_byte(uuid_send(k),0) % 64)::smallint
$$;

-- Prefer a recent write over an older compacted copy when Meta retries.
CREATE FUNCTION app_private.campaign_message(p_page uuid,p_mid text,p_contact uuid)
RETURNS SETOF app_private.campaign_message_blocks
LANGUAGE plpgsql STABLE ROWS 1 SET search_path=pg_catalog,app_private AS $$
DECLARE
    k uuid := app_private.message_key(p_mid);
    ck uuid := app_private.message_key(p_contact::text || ':' || p_mid);
BEGIN
    RETURN QUERY SELECT b.* FROM app_private.campaign_message_blocks b
    WHERE b.page_id=p_page AND b.bucket=app_private.message_bucket(k)
      AND k=ANY(b.message_keys)
      AND (p_contact IS NULL OR b.contact_keys[array_position(b.message_keys,k)]=ck)
    ORDER BY b.latest_created_at DESC,b.id DESC LIMIT 1;
END;
$$;

CREATE FUNCTION public.tokko_export_attribution(p_page uuid,p_ids text[])
RETURNS TABLE(message_id text,source_type text,source_id uuid,source_name text,
              actor_user_id uuid,actor_name text,message_kind text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
    IF cardinality(p_ids)>100 THEN RAISE EXCEPTION 'Expected up to 100 message IDs'; END IF;
    RETURN QUERY
    SELECT requested.mid,found.* FROM (SELECT DISTINCT unnest(p_ids) AS mid) requested
    CROSS JOIN LATERAL (
        SELECT a.source_type,a.source_id,a.source_name,a.actor_user_id,a.actor_name,a.message_kind
        FROM public.outbound_message_events a WHERE a.page_id=p_page AND a.message_id=requested.mid
        UNION ALL
        SELECT 'campaign',b.source_id,b.source_name,b.actor_user_id,b.actor_name,b.message_kind
        FROM app_private.campaign_message(p_page,requested.mid,NULL) b
        LIMIT 1
    ) found;
END;
$$;
REVOKE ALL ON FUNCTION public.tokko_export_attribution(uuid,text[]) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tokko_export_attribution(uuid,text[]) TO service_role;

-- Archive only settled campaign metadata, never recipients or delivery state.
-- Deletion and insertion are one statement. A failed check rolls both back.
CREATE FUNCTION app_private.pack_campaign_messages(batch_size integer)
RETURNS integer LANGUAGE plpgsql SET search_path=pg_catalog,app_private AS $$
DECLARE packed int;
BEGIN
    IF batch_size IS NULL OR batch_size NOT BETWEEN 1 AND 100000 THEN RAISE EXCEPTION 'Invalid batch size'; END IF;
    WITH candidates AS (
        SELECT id FROM public.outbound_message_events
        WHERE source_type='campaign' AND created_at < now()-interval '1 hour'
        ORDER BY created_at,id LIMIT batch_size FOR UPDATE SKIP LOCKED
    ), moved AS (
        DELETE FROM public.outbound_message_events a USING candidates c
        WHERE a.id=c.id AND a.source_type='campaign'
        RETURNING a.page_id,a.source_id,a.source_name,a.actor_user_id,a.actor_name,a.message_kind,
            a.created_at,app_private.message_key(a.message_id) AS k,
            app_private.message_key(a.contact_id::text || ':' || a.message_id) AS ck
    ), ranked AS (
        SELECT *,app_private.message_bucket(k) AS bucket,
            (row_number() OVER (PARTITION BY page_id,source_id,source_name,actor_user_id,actor_name,message_kind,
                    app_private.message_bucket(k),date_trunc('hour',created_at)
                ORDER BY k)-1)/40 AS part
        FROM moved
    ), blocks AS (
        INSERT INTO app_private.campaign_message_blocks
            (page_id,bucket,source_id,source_name,actor_user_id,actor_name,message_kind,latest_created_at,message_keys,contact_keys)
        SELECT page_id,bucket,source_id,source_name,actor_user_id,actor_name,message_kind,max(created_at),
            array_agg(k ORDER BY k),array_agg(ck ORDER BY k)
        FROM ranked
        GROUP BY page_id,bucket,source_id,source_name,actor_user_id,actor_name,message_kind,date_trunc('hour',created_at),part
        RETURNING cardinality(message_keys) AS n
    ) SELECT coalesce(sum(n),0) INTO packed FROM blocks;
    RETURN packed;
END;
$$;
REVOKE ALL ON FUNCTION app_private.message_key(text),app_private.message_bucket(uuid),
    app_private.campaign_message(uuid,text,uuid),app_private.pack_campaign_messages(integer) FROM PUBLIC,anon,authenticated;

-- Use full SHA-256 for inquiry uniqueness. The report uses id for ordering,
-- and never needs the original provider ID. ALTER also reclaims dead tuples.
ALTER TABLE public.tokko_inquiry_events DROP CONSTRAINT tokko_inquiry_events_message_id_check,
    ALTER COLUMN message_id TYPE bytea USING sha256(convert_to(message_id,'UTF8'));
ALTER TABLE public.tokko_inquiry_events RENAME COLUMN message_id TO message_digest;
ALTER TABLE public.tokko_inquiry_events ADD CHECK (octet_length(message_digest)=32);
CREATE OR REPLACE FUNCTION public.event_key(public.tokko_inquiry_events) RETURNS text
    LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$ SELECT 'sha256:' || encode($1.message_digest,'hex') $$;

-- Patch only the verified writer and resumable scan. Retain the provider
-- value until both the raw and compact attribution lookups are done.
DO $patch$
DECLARE writer text := pg_get_functiondef('public.record_tokko_inquiry_events(uuid,uuid,jsonb,boolean)'::regprocedure);
        scanner text := pg_get_functiondef('public.messaging_scan_checkpoint(uuid,uuid,text,jsonb)'::regprocedure);
BEGIN
    writer := replace(writer,'i.message_id=mid','i.message_digest=sha256(convert_to(mid,''UTF8''))');
    writer := replace(writer,'contact_id,message_id,kind','contact_id,message_digest,kind');
    writer := replace(writer,'p_contact,mid,event_kind','p_contact,sha256(convert_to(mid,''UTF8'')),event_kind');
    writer := replace(writer,'ON CONFLICT(page_id,message_id)','ON CONFLICT(page_id,message_digest)');
    writer := replace(writer,'IF FOUND THEN event_source:=ack.source_type;', $lookup$
   IF NOT FOUND THEN
     SELECT 'campaign'::text AS source_type,b.actor_user_id INTO ack
       FROM app_private.campaign_message(p_page,mid,p_contact) b;
   END IF;
   IF FOUND THEN event_source:=ack.source_type;$lookup$);
    scanner := replace(scanner,$old$i.message_id=(e.item->>'message_id')$old$,
        $new$i.message_digest=sha256(convert_to(e.item->>'message_id','UTF8'))$new$);
    scanner := replace(scanner,$old$a.source_type='campaign'))$old$,
        $new$a.source_type='campaign')
            OR EXISTS(SELECT FROM app_private.campaign_message(p_page,e.item->>'message_id',contact.id)))$new$);
    IF position('app_private.campaign_message(' IN scanner)=0 OR position('app_private.campaign_message(' IN writer)=0
       OR position('i.message_digest=' IN scanner)=0 OR position('i.message_digest=' IN writer)=0
       OR position('p_contact,sha256(' IN writer)=0 THEN RAISE EXCEPTION 'Incomplete inquiry upgrade'; END IF;
    EXECUTE writer;
    EXECUTE scanner;
END;
$patch$;
INSERT INTO app_private.schema_migrations(version,description)
VALUES ('20261214_001','Compact inquiry lookup keys and support grouped campaign attribution');
NOTIFY pgrst,'reload schema';
COMMIT;
