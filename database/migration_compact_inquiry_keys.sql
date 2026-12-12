-- The inquiry writer identifies provider messages by (page_id, message_id).
-- Keep the public event_key projection for callers that explicitly select it.
BEGIN;
SET LOCAL lock_timeout = '500ms';
SET LOCAL statement_timeout = '15s';
DO $migration$
DECLARE
    writer regprocedure := 'public.record_tokko_inquiry_events(uuid,uuid,jsonb,boolean)'::regprocedure;
    scanner regprocedure := 'public.messaging_scan_checkpoint(uuid,uuid,text,jsonb)'::regprocedure;
    definition text;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('tokko_compact_inquiry_keys', 0));
    IF EXISTS (SELECT 1 FROM app_private.schema_migrations WHERE version = '20261213_001') THEN
        RETURN;
    END IF;
    IF (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid=writer) <> '5237a1bdca6181c4e136920294cbdbb5'
        OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid=scanner) <> 'b62dc23e35e4a711f3823ed0081c66d8' THEN
        RAISE EXCEPTION 'Unexpected inquiry writer or scan checkpoint version';
    END IF;

    LOCK TABLE public.tokko_inquiry_events IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT 1 FROM public.tokko_inquiry_events WHERE event_key IS DISTINCT FROM 'message:' || message_id) THEN
        RAISE EXCEPTION 'An existing inquiry key cannot be reconstructed';
    END IF;

    -- Select the report inputs explicitly so its internal CTE does not depend
    -- on every storage column. CREATE OR REPLACE preserves grants and callers.
    CREATE OR REPLACE VIEW public.tokko_inquiry_episode_facts AS
    WITH ordered AS (
        SELECT id,page_id,contact_id,occurred_at,returning_after_days,new_contact,
            lag(occurred_at) OVER(PARTITION BY page_id,contact_id ORDER BY occurred_at,id) previous_inbound
        FROM public.tokko_inquiry_events WHERE kind='inbound'
    ), numbered AS (
        SELECT *,sum(CASE WHEN previous_inbound IS NULL OR occurred_at-previous_inbound>=make_interval(days=>returning_after_days)
            THEN 1 ELSE 0 END) OVER(PARTITION BY page_id,contact_id ORDER BY occurred_at,id) episode_number FROM ordered
    ), grouped AS (
        SELECT page_id,contact_id,episode_number,(array_agg(id ORDER BY occurred_at,id))[1] episode_id,
            min(occurred_at) started_at,max(occurred_at) last_inbound_at,count(*) inbound_messages,
            bool_or(new_contact) contains_new_contact FROM numbered GROUP BY page_id,contact_id,episode_number
    )
    SELECT *,lead(started_at) OVER(PARTITION BY page_id,contact_id ORDER BY started_at,episode_id) next_episode_at,
        CASE WHEN episode_number=1 AND contains_new_contact THEN 'new_contact' ELSE 'returning_contact' END kind
    FROM grouped;

    ALTER TABLE public.tokko_inquiry_events DROP COLUMN event_key,
        ADD CONSTRAINT tokko_inquiry_events_page_message_key UNIQUE(page_id,message_id);

    definition := pg_get_functiondef(writer);
    definition := replace(definition,'contact_id,event_key,message_id','contact_id,message_id');
    definition := replace(definition,'''message:''||mid,mid,event_kind','mid,event_kind');
    EXECUTE replace(definition,'ON CONFLICT(page_id,event_key)','ON CONFLICT(page_id,message_id)');
    definition := pg_get_functiondef(scanner);
    EXECUTE replace(definition,'i.event_key=''message:''||(e.item->>''message_id'')','i.message_id=(e.item->>''message_id'')');
    IF EXISTS (SELECT 1 FROM pg_proc WHERE oid IN (writer,scanner) AND position('event_key' in prosrc)>0) THEN
        RAISE EXCEPTION 'Unexpected event_key reference after migration';
    END IF;

    CREATE FUNCTION public.event_key(public.tokko_inquiry_events) RETURNS text
        LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS 'SELECT ''message:'' || $1.message_id';
    REVOKE ALL ON FUNCTION public.event_key(public.tokko_inquiry_events) FROM PUBLIC,anon,authenticated;
    GRANT EXECUTE ON FUNCTION public.event_key(public.tokko_inquiry_events) TO service_role;
    INSERT INTO app_private.schema_migrations(version,description)
        VALUES ('20261213_001','Store inquiry message identifiers once per event');
    NOTIFY pgrst,'reload schema';
END
$migration$;
COMMIT;
