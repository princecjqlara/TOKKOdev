-- The contact UUID references contacts.id. Keep Page and time predicates in
-- the queries, and keep the separate Page/time and unique message indexes.
BEGIN;
SET LOCAL lock_timeout = '500ms';
SET LOCAL statement_timeout = '3s';
DO $guard$
BEGIN
    IF NOT EXISTS (SELECT FROM app_private.schema_migrations WHERE version='20261214_002')
       OR EXISTS (SELECT FROM app_private.schema_migrations WHERE version='20261214_004')
       OR pg_get_indexdef('public.tokko_inquiry_events_contact_time'::regclass) IS DISTINCT FROM
          'CREATE INDEX tokko_inquiry_events_contact_time ON public.tokko_inquiry_events USING btree (page_id, contact_id, occurred_at, id)'
       OR NOT EXISTS (SELECT FROM pg_index WHERE indrelid='public.tokko_inquiry_events'::regclass
           AND indexrelid='public.tokko_inquiry_events_page_time'::regclass AND indisvalid)
       OR NOT EXISTS (SELECT FROM pg_index WHERE indrelid='public.tokko_inquiry_events'::regclass
           AND indexrelid='public.tokko_inquiry_events_page_message_key'::regclass AND indisunique AND indisvalid)
    THEN RAISE EXCEPTION 'Unexpected inquiry index or migration baseline';
    END IF;
END;
$guard$;

-- Repeated (contact, kind) pairs share B-tree entries. Also supports the
-- contact foreign key and inbound existence checks on the collection path.
CREATE INDEX tokko_inquiry_events_contact_kind ON public.tokko_inquiry_events(contact_id,kind);
DROP INDEX public.tokko_inquiry_events_contact_time;

-- Recycle obsolete row versions earlier during large saved-history imports.
-- No change to retention, job schedules, or which records get collected.
ALTER TABLE public.tokko_inquiry_events SET (
    autovacuum_vacuum_scale_factor=0.01, autovacuum_vacuum_threshold=500,
    autovacuum_analyze_scale_factor=0.02
);
ALTER TABLE public.contacts SET (
    autovacuum_vacuum_scale_factor=0.005, autovacuum_vacuum_threshold=500
);
INSERT INTO app_private.schema_migrations(version,description)
VALUES ('20261214_004','Narrow inquiry contact lookup and recycle obsolete contact and inquiry versions sooner');
COMMIT;
