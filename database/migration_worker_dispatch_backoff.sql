-- Preserve each installed job's eligibility, cadence, leases and cooldowns.
-- Only the HTTP dispatch gains durable backoff after hosting/network failures.
BEGIN;
CREATE TABLE IF NOT EXISTS app_private.worker_dispatch_state (
 url TEXT PRIMARY KEY,
 last_request_id BIGINT,
 last_requested_at TIMESTAMPTZ,
 last_batch_at TIMESTAMPTZ,
 batch_count INTEGER NOT NULL DEFAULT 0,
 batch_limit INTEGER NOT NULL DEFAULT 1,
 timeout_milliseconds INTEGER NOT NULL DEFAULT 30000,
 healthy BOOLEAN NOT NULL DEFAULT FALSE,
 consecutive_failures INTEGER NOT NULL DEFAULT 0,
 last_status INTEGER,
 next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
REVOKE ALL ON app_private.worker_dispatch_state FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION app_private.dispatch_tokko_worker(url TEXT,timeout_milliseconds INTEGER DEFAULT 30000)
RETURNS SETOF BIGINT LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app_private AS $$
DECLARE v_url TEXT:=url; v_timeout INTEGER:=timeout_milliseconds;
 state app_private.worker_dispatch_state; response RECORD; request_id BIGINT;
 failed BOOLEAN:=FALSE; failure_time TIMESTAMPTZ; delay_seconds INTEGER;
BEGIN
 IF v_url !~ '^https://tokkosystem[.]vercel[.]app/api/cron/(campaign-scheduled|messaging-auto-tag|sync|exports)$'
  OR v_timeout IS NULL OR v_timeout NOT BETWEEN 1000 AND 90000 THEN
  RAISE EXCEPTION 'Unsupported worker dispatch' USING ERRCODE='22023';
 END IF;
 INSERT INTO app_private.worker_dispatch_state(url) VALUES(v_url) ON CONFLICT DO NOTHING;
 SELECT * INTO state FROM app_private.worker_dispatch_state s WHERE s.url=v_url FOR UPDATE;
 -- A healthy tag scheduler may retain its existing three-request batch.
 -- Recovery always starts with one probe, even when many Pages are overdue.
 IF state.last_batch_at=transaction_timestamp() THEN
  IF state.batch_count>=state.batch_limit THEN RETURN;END IF;
 ELSE
  IF state.last_request_id IS NOT NULL THEN
   SELECT r.status_code,r.timed_out,r.error_msg IS NOT NULL AS network_error,r.created
   INTO response FROM net._http_response r WHERE r.id=state.last_request_id;
   IF FOUND THEN
    IF response.status_code BETWEEN 200 AND 299 AND NOT coalesce(response.timed_out,FALSE) AND NOT response.network_error THEN
     state.healthy:=TRUE;state.last_status:=response.status_code;
     state.consecutive_failures:=0;state.next_attempt_at:=clock_timestamp();
    ELSE
     failed:=TRUE;failure_time:=response.created;state.last_status:=response.status_code;
    END IF;
    state.last_request_id:=NULL;
   ELSIF state.last_requested_at+make_interval(secs=>state.timeout_milliseconds/1000+30)>clock_timestamp() THEN
    RETURN;
   ELSE
    -- Missing/expired responses cannot leave a worker suspended forever.
    failed:=TRUE;failure_time:=clock_timestamp();state.last_status:=NULL;state.last_request_id:=NULL;
   END IF;
   IF failed THEN
    state.healthy:=FALSE;state.consecutive_failures:=least(state.consecutive_failures+1,10);
    delay_seconds:=least(900,(CASE WHEN state.last_status IN(401,402,403,404,410) THEN 300 ELSE 60 END)
     *power(2,least(state.consecutive_failures-1,4))::INTEGER);
    state.next_attempt_at:=failure_time+make_interval(secs=>delay_seconds);
   END IF;
   UPDATE app_private.worker_dispatch_state s SET healthy=state.healthy,
    consecutive_failures=state.consecutive_failures,last_status=state.last_status,
    next_attempt_at=state.next_attempt_at,last_request_id=state.last_request_id WHERE s.url=v_url;
  END IF;
  IF state.next_attempt_at>clock_timestamp() THEN RETURN;END IF;
  state.batch_count:=0;
  state.batch_limit:=CASE WHEN state.healthy AND v_url LIKE '%/messaging-auto-tag' THEN 3 ELSE 1 END;
 END IF;
 SELECT net.http_get(url:=v_url,timeout_milliseconds:=v_timeout) INTO request_id;
 UPDATE app_private.worker_dispatch_state s SET last_request_id=request_id,last_requested_at=clock_timestamp(),
  last_batch_at=transaction_timestamp(),batch_count=state.batch_count+1,batch_limit=state.batch_limit,
  timeout_milliseconds=v_timeout WHERE s.url=v_url;
 RETURN NEXT request_id;
END;$$;
REVOKE ALL ON FUNCTION app_private.dispatch_tokko_worker(TEXT,INTEGER) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app_private.dispatch_tokko_worker(TEXT,INTEGER) TO postgres;

DO $$DECLARE job RECORD;BEGIN
 FOR job IN SELECT jobid,command FROM cron.job WHERE jobname IN
  ('tokko-campaign-delivery','tokko-messaging-auto-tag','tokko-saved-data-workers') LOOP
  IF position('net.http_get' IN job.command)>0 THEN
   PERFORM cron.alter_job(job.jobid,command:=replace(job.command,'net.http_get','app_private.dispatch_tokko_worker'));
  ELSIF position('app_private.dispatch_tokko_worker' IN job.command)=0 THEN
   RAISE EXCEPTION 'Unexpected worker command; inspect before changing this job';
  END IF;
 END LOOP;
END;$$;
INSERT INTO app_private.schema_migrations(version,description)
VALUES('20261204_002','Durable worker dispatch backoff with bounded recovery probes and unchanged queue eligibility')
ON CONFLICT(version) DO NOTHING;
COMMIT;
