-- Export artifacts expire 48 hours after creation; retries never extend them.
BEGIN;
ALTER TABLE public.conversation_export_jobs ALTER COLUMN expires_at SET DEFAULT (NOW()+INTERVAL '48 hours');
CREATE OR REPLACE FUNCTION app_private.enforce_export_retention()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF TG_OP='UPDATE' THEN NEW.created_at:=OLD.created_at;END IF;
 NEW.expires_at:=LEAST(COALESCE(NEW.expires_at,NEW.created_at+INTERVAL '48 hours'),NEW.created_at+INTERVAL '48 hours');
 RETURN NEW;
END;$$;
REVOKE ALL ON FUNCTION app_private.enforce_export_retention() FROM PUBLIC,anon,authenticated;
DROP TRIGGER IF EXISTS enforce_export_retention ON public.conversation_export_jobs;
CREATE TRIGGER enforce_export_retention BEFORE INSERT OR UPDATE OF created_at,expires_at
 ON public.conversation_export_jobs FOR EACH ROW EXECUTE FUNCTION app_private.enforce_export_retention();
UPDATE public.conversation_export_jobs SET expires_at=created_at+INTERVAL '48 hours'
 WHERE expires_at>created_at+INTERVAL '48 hours';
CREATE INDEX IF NOT EXISTS idx_conversation_export_jobs_expiry ON public.conversation_export_jobs(expires_at);

-- Enumerate metadata only. Actual bytes must be removed through Storage API,
-- never by deleting storage.objects rows directly.
CREATE OR REPLACE FUNCTION public.expired_conversation_export_objects(p_limit INTEGER DEFAULT 100)
RETURNS TABLE(name TEXT) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,storage AS $$
 SELECT o.name FROM storage.objects o
 LEFT JOIN public.conversation_export_jobs j
  ON j.storage_prefix=split_part(o.name,'/',1)||'/'||split_part(o.name,'/',2)
 WHERE o.bucket_id='conversation-exports'
  AND (o.created_at<=NOW()-INTERVAL '48 hours' OR j.expires_at<=NOW())
 ORDER BY o.created_at,o.name LIMIT LEAST(GREATEST(COALESCE(p_limit,100),1),100);
$$;
CREATE OR REPLACE FUNCTION public.finish_expired_conversation_exports(p_limit INTEGER DEFAULT 25)
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,storage AS $$
DECLARE removed INTEGER;
BEGIN
 DELETE FROM public.conversation_export_jobs j WHERE j.id IN (
  SELECT e.id FROM public.conversation_export_jobs e WHERE e.expires_at<=NOW()
   AND NOT(e.status='running' AND e.claimed_at>NOW()-INTERVAL '6 minutes')
   AND NOT EXISTS(SELECT 1 FROM storage.objects o WHERE o.bucket_id='conversation-exports'
    AND starts_with(o.name,e.storage_prefix||'/'))
  ORDER BY e.expires_at,e.id LIMIT LEAST(GREATEST(COALESCE(p_limit,25),1),100)
  FOR UPDATE OF e SKIP LOCKED
 );
 GET DIAGNOSTICS removed=ROW_COUNT;RETURN removed;
END;$$;
REVOKE ALL ON FUNCTION public.expired_conversation_export_objects(INTEGER),public.finish_expired_conversation_exports(INTEGER)
 FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.expired_conversation_export_objects(INTEGER),public.finish_expired_conversation_exports(INTEGER)
 TO service_role,postgres;

-- Extend the installed export eligibility only. Keep the current dispatch
-- backoff, import conditions, cadence and enabled state intact.
DO $$DECLARE job RECORD; updated_command TEXT;BEGIN
 SELECT jobid,command INTO job FROM cron.job WHERE jobname='tokko-saved-data-workers';
 IF NOT FOUND THEN RAISE EXCEPTION 'The saved-data worker scheduler is required';END IF;
 IF position('public.expired_conversation_export_objects' IN job.command)=0 THEN
  -- Keep the existing host-health gate around both active work and cleanup.
  updated_command:=regexp_replace(job.command,
   '(SELECT ''https://tokkosystem[.]vercel[.]app/api/cron/exports''[[:space:]]+WHERE (?:gate[.]ready = 1 AND )?)EXISTS',
   E'\\1(EXISTS');
  IF updated_command=job.command THEN RAISE EXCEPTION 'Unexpected export eligibility';END IF;
  IF updated_command !~ '\)\s*worker;\s*$' THEN RAISE EXCEPTION 'Unexpected worker ending';END IF;
  updated_command:=regexp_replace(updated_command,'\)\s*worker;\s*$',
    ' OR EXISTS(SELECT 1 FROM public.conversation_export_jobs expired WHERE expired.expires_at<=NOW())
      OR EXISTS(SELECT 1 FROM public.expired_conversation_export_objects(1))) ) worker;');
  PERFORM cron.alter_job(job.jobid,command:=updated_command);
 END IF;
END;$$;
INSERT INTO app_private.schema_migrations(version,description)
VALUES('20261204_005','Enforce 48-hour export retention and recover expired and orphaned artifact cleanup')
ON CONFLICT(version) DO NOTHING;
NOTIFY pgrst,'reload schema';
COMMIT;
