-- Forward fix for 20261208_003. Preserve receipt message IDs.
BEGIN;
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
    IF p_results IS NULL OR jsonb_typeof(p_results) <> 'array' THEN
        RAISE EXCEPTION 'p_results must be an array with at most 500 entries';
    END IF;
    IF jsonb_array_length(p_results) > 500 THEN
        RAISE EXCEPTION 'p_results must be an array with at most 500 entries';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_results) result
        WHERE jsonb_typeof(result->'success') IS DISTINCT FROM 'boolean') THEN
        RAISE EXCEPTION 'every result must include a boolean success';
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

    -- The existing mirror trigger creates recurring failure rows. Attach the
    -- structured evidence only after every claim has been validated.
    IF COALESCE(v_is_loop, FALSE) OR v_recurrence <> 'none' THEN
        UPDATE public.campaign_delivery_failures failure SET diagnostic = result.diagnostic
        FROM jsonb_to_recordset(p_results) AS result(contact_id UUID, success BOOLEAN, diagnostic JSONB)
        WHERE failure.campaign_id = p_campaign_id AND failure.contact_id = result.contact_id AND NOT result.success;
    END IF;

    WITH result_rows AS (
        SELECT result.success, CASE
            WHEN result.diagnostic->>'kind' IN ('recipient_unavailable', 'conversation_unavailable', 'messaging_policy',
                'page_configuration', 'rate_limited', 'provider_failure', 'transport_failure', 'backend_failure', 'unknown')
            THEN result.diagnostic->>'kind'
            ELSE app_private.classify_delivery_failure(result.error_message) END AS kind
        FROM jsonb_to_recordset(p_results) AS result(success BOOLEAN, error_message TEXT, diagnostic JSONB)
    ), new_counts AS (
        SELECT kind, COUNT(*) AS count FROM result_rows WHERE NOT success GROUP BY kind
    )
    UPDATE public.campaigns AS campaign SET
        sent_count = campaign.sent_count + (SELECT COUNT(*)::INTEGER FROM result_rows WHERE success),
        failed_count = campaign.failed_count + (SELECT COUNT(*)::INTEGER FROM result_rows WHERE NOT success),
        failure_counts = COALESCE((SELECT jsonb_object_agg(kind, count) FROM (
            SELECT kind, SUM(count) AS count FROM (
                SELECT key AS kind, value::BIGINT AS count FROM jsonb_each_text(campaign.failure_counts)
                UNION ALL SELECT kind, count FROM new_counts
            ) combined GROUP BY kind
        ) totals), '{}'::JSONB),
        updated_at = NOW()
    WHERE campaign.id = p_campaign_id;
    RETURN v_processed;
END;
$$;


-- Reconcile only drained one-time queues with a complete, disjoint set of outcomes.
WITH eligible AS (
    SELECT c.id, c.total_recipients FROM public.campaigns c
    WHERE c.status = 'sending' AND c.background_delivery_enabled
      AND NOT c.is_loop AND c.recurrence = 'none' AND c.audience_materialized_at IS NOT NULL
      AND c.sent_count = 0 AND c.failed_count = 0 AND c.total_recipients > 0
      AND NOT EXISTS (SELECT FROM public.campaign_recipients r WHERE r.campaign_id = c.id)
    FOR UPDATE
), outcomes AS (
    SELECT c.id, e.contact_id, true AS sent, NULL::text AS kind
    FROM eligible c JOIN public.outbound_message_events e ON e.source_id = c.id AND e.source_type = 'campaign'
    UNION ALL
    SELECT c.id, f.contact_id, false, COALESCE(f.diagnostic->>'kind', app_private.classify_delivery_failure(f.error_message))
    FROM eligible c JOIN public.campaign_delivery_failures f ON f.campaign_id = c.id
), verified AS (
    SELECT id FROM outcomes GROUP BY id
    HAVING COUNT(*) = COUNT(DISTINCT contact_id)
       AND COUNT(*) = (SELECT total_recipients FROM eligible WHERE eligible.id = outcomes.id)
), counts AS (
    SELECT o.id, sent, kind, COUNT(*) AS n FROM outcomes o JOIN verified USING (id) GROUP BY o.id, sent, kind
), totals AS (
    SELECT id, COALESCE(SUM(n) FILTER (WHERE sent), 0) AS sent,
        COALESCE(SUM(n) FILTER (WHERE NOT sent), 0) AS failed,
        COALESCE(jsonb_object_agg(kind,n) FILTER (WHERE NOT sent), '{}'::jsonb) AS categories
    FROM counts GROUP BY id
)
UPDATE public.campaigns c SET sent_count = t.sent, failed_count = t.failed, failure_counts = t.categories
FROM totals t WHERE c.id = t.id;

INSERT INTO app_private.schema_migrations(version, description)
VALUES ('20261208_004', 'Restore atomic campaign counters alongside message ID receipts and reconcile verified exhausted queues');
COMMIT;
