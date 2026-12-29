-- Install on DB2 first, then on primary in the coordinator transaction.
-- Only the internal enqueue operation gains a set-based path. Delivery and
-- receipt operations keep the original limit, token and replay checks.
DO $owner$
DECLARE ddl text; anchor text:='    IF NEW.campaign IS NULL OR NEW.page_id IS NULL OR NEW.operation IS NULL';
BEGIN
    SELECT replace(pg_get_functiondef(oid),chr(13),'') INTO STRICT ddl FROM pg_proc
    WHERE oid='horizontal.process_recipients()'::regprocedure
        AND md5(replace(prosrc,chr(13),''))='cc8e811ba8e39ce2e093079a8b771418';
    IF strpos(ddl,anchor)=0 THEN RAISE EXCEPTION 'Unexpected recipient handler'; END IF;
    EXECUTE replace(ddl,anchor,$body$
    IF NEW.operation='enqueue' AND NEW.claim_token IS NULL AND NEW.campaign IS NOT NULL
        AND NEW.page_id IS NOT NULL AND jsonb_typeof(NEW.items)='array'
        AND jsonb_array_length(NEW.items) BETWEEN 501 AND 20000 THEN
        WITH requested AS MATERIALIZED (
            SELECT * FROM jsonb_to_recordset(NEW.items)
                r(contact_id uuid,bucket integer,epoch bigint,scheduled_at timestamptz,next_scheduled_at timestamptz)
        ), verified AS MATERIALIZED (
            SELECT r.* FROM requested r JOIN horizontal.contacts c
                ON c.id=r.contact_id AND c.page_id=NEW.page_id AND c.bucket=r.bucket
            JOIN horizontal.buckets b ON b.bucket=c.bucket AND b.active AND b.epoch=r.epoch
            ORDER BY c.id FOR SHARE OF c,b
        ), added AS (
            INSERT INTO horizontal.campaign_recipients(campaign_id,contact_id,status,scheduled_at,next_scheduled_at)
            SELECT NEW.campaign,contact_id,'pending',scheduled_at,next_scheduled_at FROM verified
            ON CONFLICT(campaign_id,contact_id) DO NOTHING RETURNING 1
        )
        SELECT count(*)::int,(SELECT count(DISTINCT contact_id) FROM verified) INTO NEW.affected,n FROM added;
        IF n<>jsonb_array_length(NEW.items) THEN
            RAISE EXCEPTION 'Incomplete or duplicate audience' USING ERRCODE='40001';
        END IF;
        RETURN NEW;
    END IF;
$body$||anchor);
END $owner$;
