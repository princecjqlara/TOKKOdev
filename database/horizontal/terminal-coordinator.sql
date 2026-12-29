IMPORT FOREIGN SCHEMA horizontal LIMIT TO (terminal_batch,retained_campaigns)
    FROM SERVER tokko_horizontal_store INTO horizontal_peer;
ALTER FOREIGN TABLE horizontal_peer.terminal_batch OPTIONS (ADD updatable 'true');
REVOKE ALL ON horizontal_peer.terminal_batch,horizontal_peer.retained_campaigns FROM PUBLIC,anon,authenticated,service_role;
DO $$ BEGIN
    IF (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc
        WHERE oid='public.cleanup_terminal_campaign_recipients(interval,integer)'::regprocedure)
        IS DISTINCT FROM '0e534f1e0f41967c0077c0916e90702a'
    THEN RAISE EXCEPTION 'Unexpected retention definition'; END IF;
END $$;
CREATE OR REPLACE FUNCTION public.cleanup_terminal_campaign_recipients(
    retention interval DEFAULT interval '1 day', batch_size integer DEFAULT 50000)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE targets jsonb; local_count int; remote_count int; budget int:=least(256,batch_size);
BEGIN
    IF retention IS NULL OR retention<interval '1 day' OR batch_size IS NULL OR batch_size NOT BETWEEN 1 AND 100000
    THEN RAISE EXCEPTION 'Invalid recipient retention or cleanup batch size'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended('tokko:retention:recipients',0)) THEN RETURN 0; END IF;
    PERFORM FROM horizontal.online_control WHERE singleton AND NOT pending FOR SHARE SKIP LOCKED;
    IF NOT FOUND OR EXISTS(SELECT FROM horizontal.dispatch_holds) THEN RETURN 0; END IF;
    IF horizontal.online_exclusion()<>-1 THEN RETURN 0; END IF;
    -- Only lock eligible campaigns. Skip any manual Stop, live lease or
    -- cooldown. No remote deletion depends on committing a local change.
    SELECT jsonb_agg(t) INTO targets FROM (
        SELECT c.id,c.page_id FROM public.campaigns c JOIN public.pages p ON p.id=c.page_id
        WHERE c.status IN ('completed','cancelled','failed') AND NOT coalesce(c.is_loop,false)
          AND coalesce(c.loop_status,'')<>'active'
          AND coalesce(c.last_error,'') NOT LIKE 'Stopped manually.%'
          AND (p.campaign_delivery_lease_until IS NULL OR p.campaign_delivery_lease_until<=now())
          AND (p.campaign_delivery_cooldown_until IS NULL OR p.campaign_delivery_cooldown_until<=now())
          AND coalesce(c.completed_at,c.updated_at,c.created_at)<now()-retention
          AND (c.recipient_history_purged_at IS NULL OR c.id IN (
            SELECT campaign_id FROM horizontal.retained_campaigns
            UNION SELECT campaign_id FROM horizontal_peer.retained_campaigns))
        ORDER BY coalesce(c.completed_at,c.updated_at,c.created_at),c.id
        LIMIT 128 FOR UPDATE OF c SKIP LOCKED
    ) t;
    IF targets IS NULL THEN RETURN 0; END IF;
    INSERT INTO horizontal.terminal_batch(campaigns,budget) VALUES(targets,budget)
        RETURNING removed INTO STRICT local_count;
    IF local_count IS NULL OR local_count NOT BETWEEN 0 AND budget THEN RAISE EXCEPTION 'Invalid local receipt'; END IF;
    remote_count:=0;
    IF local_count<budget THEN
        INSERT INTO horizontal_peer.terminal_batch(campaigns,budget) VALUES(targets,budget-local_count)
            RETURNING removed INTO STRICT remote_count;
        IF remote_count IS NULL OR remote_count NOT BETWEEN 0 AND budget-local_count
        THEN RAISE EXCEPTION 'Invalid remote receipt'; END IF;
    END IF;
    WITH live AS MATERIALIZED (
        SELECT campaign_id FROM horizontal.retained_campaigns
        UNION SELECT campaign_id FROM horizontal_peer.retained_campaigns
    )
    UPDATE public.campaigns c SET recipient_history_purged_at=now()
        FROM jsonb_to_recordset(targets) t(id uuid)
        WHERE c.id=t.id AND c.recipient_history_purged_at IS NULL
          AND NOT EXISTS(SELECT FROM live WHERE campaign_id=t.id);
    RETURN local_count+remote_count;
END $$;
UPDATE app_private.database_maintenance_config SET delete_batch_size=256 WHERE id=1 AND delete_batch_size=16;
