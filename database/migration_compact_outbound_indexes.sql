-- The global unique message-ID index already resolves an exact message or IN
-- lookup; the Page predicate still applies to the fetched row. Retain both the
-- unique constraint and the Page/time index used for history browsing.
BEGIN;
DO $$BEGIN
 IF NOT EXISTS(
  SELECT 1 FROM pg_index i JOIN pg_class t ON t.oid=i.indrelid
  JOIN pg_namespace n ON n.oid=t.relnamespace JOIN pg_attribute a ON a.attrelid=t.oid AND a.attname='message_id'
  WHERE n.nspname='public' AND t.relname='outbound_message_events' AND i.indisunique AND i.indisvalid
   AND i.indnkeyatts=1 AND i.indkey[0]=a.attnum AND i.indpred IS NULL AND i.indexprs IS NULL
 ) THEN RAISE EXCEPTION 'The global unique message-ID index must be present and valid';END IF;
END;$$;
DROP INDEX IF EXISTS public.idx_outbound_message_events_page_message;
INSERT INTO app_private.schema_migrations(version,description)
VALUES('20261204_003','Remove redundant outbound lookup index while retaining every message and uniqueness constraint')
ON CONFLICT(version) DO NOTHING;
COMMIT;
