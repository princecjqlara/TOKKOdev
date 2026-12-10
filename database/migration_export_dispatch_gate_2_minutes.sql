-- Dispatch queued conversation exports to the background worker after 2
-- minutes without a browser worker, instead of 5. Edits only the exports
-- branch of the installed saved-data worker command; the contact-import
-- branch, host-health gate, dispatch backoff and retention cleanup are
-- untouched. Claim concurrency is unaffected: claim_conversation_export_job
-- and the 6-minute stale lease still prevent double processing.
BEGIN;
DO $$
DECLARE job RECORD; updated_command TEXT; matches INTEGER;
BEGIN
 SELECT jobid,command INTO job FROM cron.job WHERE jobname='tokko-saved-data-workers';
 IF NOT FOUND THEN RAISE EXCEPTION 'The saved-data worker scheduler is required'; END IF;
 -- Already applied (idempotent re-run).
 IF position('j.updated_at<=NOW()-INTERVAL ''2 minutes''' IN job.command)>0 THEN
  RAISE NOTICE 'Export dispatch gate already set to 2 minutes';
 ELSE
  matches:=(length(job.command)-length(replace(job.command,
    'j.updated_at<=NOW()-INTERVAL ''5 minutes''','')))/length('j.updated_at<=NOW()-INTERVAL ''5 minutes''');
  IF matches<>1 THEN RAISE EXCEPTION 'Unexpected export eligibility: expected exactly one export updated_at gate, found %', matches; END IF;
  updated_command:=replace(job.command,
    'j.updated_at<=NOW()-INTERVAL ''5 minutes''',
    'j.updated_at<=NOW()-INTERVAL ''2 minutes''');
  IF updated_command=job.command THEN RAISE EXCEPTION 'Export dispatch gate was not changed'; END IF;
  PERFORM cron.alter_job(job.jobid,command:=updated_command);
 END IF;
END;
$$;
-- Rollback: restore the previous command text saved before applying
-- (SELECT command FROM cron.job WHERE jobname='tokko-saved-data-workers'),
-- by replacing INTERVAL '2 minutes' back to INTERVAL '5 minutes' inside the
-- exports branch through cron.alter_job.
INSERT INTO app_private.schema_migrations(version,description)
VALUES('20261210_001','Dispatch queued conversation exports after 2 minutes without a browser worker')
ON CONFLICT(version) DO NOTHING;
COMMIT;
