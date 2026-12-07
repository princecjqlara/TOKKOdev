-- Bulk campaign attribution moves onto the recipient receipt.
--
-- outbound_message_events held one row per campaign send (864k rows, 100%
-- source_type='campaign'), yet only 7% ever joined an insight episode and
-- exports only look back days. The campaign, contact, time and actor are all
-- already on campaign_recipients; only the Meta message id was missing.
--
-- One additivity note: finish_campaign_recipient_batch deletes non-loop
-- recipients on completion, so message ids for finished one-shot campaigns
-- are not retained. Attribution for those conversations comes from the
-- Messenger echo in tokko_inquiry_events (which remains). Loop campaigns keep
-- their rows and gain durable per-send attribution. The upsert trigger that
-- mirrored campaign sends into inquiry events is unchanged: it fires on
-- outbound_message_events writes, which bulk sends no longer produce; the
-- echo path already covers those conversations.

BEGIN;
ALTER TABLE public.campaign_recipients
    ADD COLUMN IF NOT EXISTS message_id TEXT
    CHECK (message_id IS NULL OR char_length(message_id) BETWEEN 1 AND 500);

CREATE OR REPLACE FUNCTION public.finish_campaign_recipient_batch(
    p_campaign_id UUID,
    p_claim_token UUID,
    p_results JSONB
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_is_loop BOOLEAN;
    v_recurrence TEXT;
    v_processed INTEGER := 0;
BEGIN
    IF jsonb_typeof(p_results) <> 'array' OR jsonb_array_length(p_results) > 500 THEN
        RAISE EXCEPTION 'p_results must be an array with at most 500 entries';
    END IF;

    SELECT campaign.is_loop, COALESCE(campaign.recurrence, 'none')
    INTO v_is_loop, v_recurrence
    FROM public.campaigns AS campaign
    WHERE campaign.id = p_campaign_id;

    IF NOT FOUND THEN
        RETURN 0;
    END IF;

    IF COALESCE(v_is_loop, FALSE) OR v_recurrence <> 'none' THEN
        WITH result_rows AS (
            SELECT result.contact_id, result.success,
                   NULLIF(result.message_id, '') AS message_id,
                   COALESCE(NULLIF(result.error_message, ''), 'Unknown delivery error') AS error_message
            FROM jsonb_to_recordset(p_results)
                AS result(contact_id UUID, success BOOLEAN, error_message TEXT, message_id TEXT)
        ),
        finished AS (
            UPDATE public.campaign_recipients AS recipient
            SET status = CASE WHEN result.success THEN 'sent' ELSE 'failed' END,
                sent_at = CASE WHEN result.success THEN NOW() ELSE recipient.sent_at END,
                message_id = COALESCE(result.message_id, recipient.message_id),
                error_message = CASE WHEN result.success THEN NULL ELSE result.error_message END,
                claim_token = NULL,
                claimed_at = NULL
            FROM result_rows AS result
            WHERE recipient.campaign_id = p_campaign_id
              AND recipient.contact_id = result.contact_id
              AND recipient.status = 'processing'
              AND recipient.claim_token = p_claim_token
            RETURNING recipient.contact_id
        )
        SELECT COUNT(*)::INTEGER INTO v_processed FROM finished;
    ELSE
        WITH result_rows AS (
            SELECT result.contact_id, result.success,
                   NULLIF(result.message_id, '') AS message_id,
                   COALESCE(NULLIF(result.error_message, ''), 'Unknown delivery error') AS error_message,
                   result.diagnostic
            FROM jsonb_to_recordset(p_results)
                AS result(contact_id UUID, success BOOLEAN, error_message TEXT, message_id TEXT, diagnostic JSONB)
        ),
        finished AS (
            DELETE FROM public.campaign_recipients AS recipient
            USING result_rows AS result
            WHERE recipient.campaign_id = p_campaign_id
              AND recipient.contact_id = result.contact_id
              AND recipient.status = 'processing'
              AND recipient.claim_token = p_claim_token
            RETURNING recipient.contact_id, result.success, result.error_message, result.diagnostic
        ),
        failures AS (
            INSERT INTO public.campaign_delivery_failures (campaign_id, contact_id, error_message, diagnostic, failed_at, attempt_count)
            SELECT p_campaign_id, finished.contact_id, finished.error_message, finished.diagnostic, NOW(), 1
            FROM finished
            WHERE NOT finished.success
            ON CONFLICT (campaign_id, contact_id) DO UPDATE
            SET error_message = EXCLUDED.error_message,
                diagnostic = COALESCE(EXCLUDED.diagnostic, public.campaign_delivery_failures.diagnostic),
                failed_at = EXCLUDED.failed_at,
                attempt_count = LEAST(32767, public.campaign_delivery_failures.attempt_count + 1)
            RETURNING 1
        )
        SELECT COUNT(*)::INTEGER INTO v_processed FROM finished;
    END IF;

    IF v_processed <> jsonb_array_length(p_results) THEN
        RAISE EXCEPTION 'Claimed recipient count does not match results' USING ERRCODE = '40001';
    END IF;

    RETURN v_processed;
END;
$$;

REVOKE ALL ON FUNCTION public.finish_campaign_recipient_batch(UUID, UUID, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finish_campaign_recipient_batch(UUID, UUID, JSONB) TO service_role;

CREATE OR REPLACE FUNCTION public.finish_loop_campaign_recipient(
    p_campaign_id UUID,
    p_contact_id UUID,
    p_claim_token UUID,
    p_success BOOLEAN,
    p_next_scheduled_at TIMESTAMPTZ DEFAULT NULL,
    p_error_message TEXT DEFAULT NULL,
    p_message_id TEXT DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_matched BOOLEAN := FALSE;
BEGIN
    UPDATE public.campaign_recipients AS recipient
    SET status = CASE WHEN p_success THEN 'pending' ELSE 'failed' END,
        message_sent_count = COALESCE(recipient.message_sent_count, 0) + 1,
        last_contacted_at = CASE WHEN p_success THEN NOW() ELSE recipient.last_contacted_at END,
        next_scheduled_at = CASE WHEN p_success THEN p_next_scheduled_at ELSE recipient.next_scheduled_at END,
        scheduled_at = CASE WHEN p_success THEN NULL ELSE recipient.scheduled_at END,
        message_id = CASE WHEN p_success THEN COALESCE(NULLIF(p_message_id, ''), recipient.message_id) ELSE recipient.message_id END,
        error_message = CASE WHEN p_success THEN NULL ELSE COALESCE(NULLIF(p_error_message, ''), 'Unknown delivery error') END,
        claim_token = NULL,
        claimed_at = NULL
    WHERE recipient.campaign_id = p_campaign_id
      AND recipient.contact_id = p_contact_id
      AND recipient.status = 'processing'
      AND recipient.claim_token = p_claim_token;
    v_matched := FOUND;

    RETURN v_matched;
END;
$$;

REVOKE ALL ON FUNCTION public.finish_loop_campaign_recipient(UUID, UUID, UUID, BOOLEAN, TIMESTAMPTZ, TEXT, TEXT)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finish_loop_campaign_recipient(UUID, UUID, UUID, BOOLEAN, TIMESTAMPTZ, TEXT, TEXT)
    TO service_role;

-- Compact the drained audit store once; retention keeps it bounded afterward.
-- Export attribution for conversations newer than 30 days is unaffected;
-- bulk campaign sends older than that fall back to the campaign name.
CREATE INDEX IF NOT EXISTS idx_outbound_message_events_created
    ON public.outbound_message_events (created_at);
DELETE FROM public.outbound_message_events WHERE source_type = 'campaign';
DROP INDEX IF EXISTS idx_outbound_message_events_created;

ALTER TABLE outbound_message_events SET (
    autovacuum_vacuum_scale_factor = 0.01,
    autovacuum_vacuum_threshold = 2000
);

INSERT INTO app_private.schema_migrations(version,description)
VALUES('20261208_003','Carry bulk campaign attribution on recipient receipts instead of per-send audit rows')
ON CONFLICT(version) DO NOTHING;
NOTIFY pgrst,'reload schema';
COMMIT;
