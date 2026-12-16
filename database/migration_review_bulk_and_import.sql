-- Additive, service-only. The original selection RPC remains available to older clients.
BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='5s';
DO $guard$
BEGIN
    IF (SELECT max(version) FROM app_private.schema_migrations) IS DISTINCT FROM '20261215_002'
       OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid=
           'public.create_filtered_tracked_bulk_campaign(uuid,uuid,text,text,text,text,text,uuid[],uuid[],uuid[],date,date,text,integer,integer)'::regprocedure)
           IS DISTINCT FROM 'dd0b076be6506073f0f0ea127a438fd8'
       OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid=
           'public.finish_contact_import_slice(uuid,uuid,jsonb,text,text)'::regprocedure)
           IS DISTINCT FROM '64b41345aad8d13ca19173dee619db84'
    THEN RAISE EXCEPTION 'Unexpected bulk selection or import baseline'; END IF;
END;
$guard$;

-- Keep the selection rules in one place for both the review and the insert.
CREATE FUNCTION app_private.tokko_bulk_contacts(
    p_page_id uuid, p_search text, p_include_tag_ids uuid[], p_exclude_tag_ids uuid[],
    p_excluded_contact_ids uuid[], p_date_from date, p_date_to date, p_date_filter_mode text
) RETURNS TABLE(id uuid, last_interaction_at timestamptz, last_inbound_at timestamptz)
LANGUAGE sql STABLE AS $selection$
        SELECT contact.id, contact.last_interaction_at, contact.last_inbound_at
        FROM public.contacts AS contact
        WHERE contact.page_id = p_page_id
          AND contact.psid IS NOT NULL
          AND contact.psid <> ''
          AND (
              COALESCE(BTRIM(p_search), '') = ''
              OR contact.name ILIKE ('%' || BTRIM(p_search) || '%')
          )
          AND (
              COALESCE(CARDINALITY(p_include_tag_ids), 0) = 0
              OR EXISTS (
                  SELECT 1 FROM public.contact_tags AS included_tag
                  WHERE included_tag.contact_id = contact.id
                    AND included_tag.tag_id = ANY(p_include_tag_ids)
              )
          )
          AND (
              COALESCE(CARDINALITY(p_exclude_tag_ids), 0) = 0
              OR NOT EXISTS (
                  SELECT 1 FROM public.contact_tags AS excluded_tag
                  WHERE excluded_tag.contact_id = contact.id
                    AND excluded_tag.tag_id = ANY(p_exclude_tag_ids)
              )
          )
          AND (
              COALESCE(CARDINALITY(p_excluded_contact_ids), 0) = 0
              OR contact.id <> ALL(p_excluded_contact_ids)
          )
          AND (
              (
                  LOWER(COALESCE(p_date_filter_mode, 'include')) <> 'exclude'
                  AND (p_date_from IS NULL OR COALESCE(contact.first_interaction_at, contact.created_at) >= p_date_from::TIMESTAMPTZ)
                  AND (p_date_to IS NULL OR COALESCE(contact.first_interaction_at, contact.created_at) < (p_date_to + 1)::TIMESTAMPTZ)
              )
              OR
              (
                  LOWER(COALESCE(p_date_filter_mode, 'include')) = 'exclude'
                  AND (
                      (p_date_from IS NULL AND p_date_to IS NULL)
                      OR (p_date_from IS NOT NULL AND COALESCE(contact.first_interaction_at, contact.created_at) < p_date_from::TIMESTAMPTZ)
                      OR (p_date_to IS NOT NULL AND COALESCE(contact.first_interaction_at, contact.created_at) >= (p_date_to + 1)::TIMESTAMPTZ)
                  )
              )
          );
$selection$;
REVOKE ALL ON FUNCTION app_private.tokko_bulk_contacts FROM PUBLIC, anon, authenticated;

-- The browser receives counts only. No campaign is written for a review prompt.
CREATE FUNCTION public.tokko_review_bulk_campaign(
    p_page_id uuid, p_created_by uuid, p_name text, p_message_text text,
    p_template_name text, p_template_language text, p_search text,
    p_include_tag_ids uuid[], p_exclude_tag_ids uuid[], p_excluded_contact_ids uuid[],
    p_date_from date, p_date_to date, p_date_filter_mode text,
    p_slice_offset integer, p_slice_limit integer, p_confirm_skip integer
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $body$
DECLARE
    v_campaign_id uuid := gen_random_uuid();
    v_materialized_at timestamptz := clock_timestamp();
    v_recipient_count integer;
    skipped uuid[];
BEGIN
    IF p_page_id IS NULL OR p_created_by IS NULL OR nullif(btrim(p_name),'') IS NULL
       OR nullif(btrim(p_message_text),'') IS NULL OR p_slice_limit IS NOT NULL OR coalesce(p_slice_offset,0) <> 0
    THEN RAISE EXCEPTION 'Expected an unsliced immediate campaign' USING ERRCODE='22023'; END IF;

    SELECT ARRAY(
        WITH recent AS MATERIALIZED (
            SELECT f.contact_id, max(f.failed_at) FILTER (
                WHERE f.diagnostic->>'kind'='recipient_unavailable'
            ) AS failed_at
            FROM public.campaigns campaign
            JOIN public.campaign_delivery_failures f ON f.campaign_id=campaign.id
            WHERE campaign.page_id=p_page_id
              AND f.failed_at BETWEEN now()-interval '24 hours' AND now()
            GROUP BY f.contact_id
        )
        SELECT contact.id
        FROM recent f JOIN app_private.tokko_bulk_contacts(p_page_id,p_search,p_include_tag_ids,p_exclude_tag_ids,
            p_excluded_contact_ids,p_date_from,p_date_to,p_date_filter_mode) contact ON f.contact_id=contact.id
        WHERE f.failed_at IS NOT NULL
          AND (contact.last_inbound_at IS NULL OR contact.last_inbound_at < f.failed_at)
          AND (contact.last_interaction_at IS NULL OR contact.last_interaction_at < f.failed_at)
    ) INTO skipped;
    IF cardinality(skipped)>0 AND p_confirm_skip IS DISTINCT FROM cardinality(skipped) THEN
        RETURN jsonb_build_object('unavailable_count',cardinality(skipped));
    END IF;

    INSERT INTO public.campaigns (
        id, page_id, name, message_text, status, total_recipients,
        sent_count, failed_count, created_by, audience_mode,
        audience_materialized_at, use_best_time, is_loop, loop_status,
        use_ai_message, template_name, template_language, recurrence,
        created_at, updated_at
    ) VALUES (
        v_campaign_id, p_page_id, BTRIM(p_name), p_message_text, 'draft', 0,
        0, 0, p_created_by, 'specific', NULL, FALSE, FALSE, 'stopped', FALSE,
        NULLIF(BTRIM(p_template_name), ''),
        CASE WHEN NULLIF(BTRIM(p_template_name), '') IS NULL THEN NULL ELSE NULLIF(BTRIM(p_template_language), '') END,
        'none', v_materialized_at, v_materialized_at
    );

    INSERT INTO public.campaign_recipients (campaign_id,contact_id,status)
    SELECT v_campaign_id,c.id,'pending'
    FROM app_private.tokko_bulk_contacts(p_page_id,p_search,p_include_tag_ids,p_exclude_tag_ids,
        p_excluded_contact_ids,p_date_from,p_date_to,p_date_filter_mode) c
    WHERE NOT EXISTS (SELECT FROM unnest(skipped) AS s(id) WHERE s.id=c.id)
    ORDER BY c.last_interaction_at DESC NULLS LAST,c.id;
    GET DIAGNOSTICS v_recipient_count=ROW_COUNT;
    IF v_recipient_count=0 THEN
        RAISE EXCEPTION 'No sendable contacts matched this selection. Review the unavailable recipient filter.' USING ERRCODE='22023';
    END IF;
    UPDATE public.campaigns SET total_recipients=v_recipient_count,
        audience_materialized_at=v_materialized_at, updated_at=v_materialized_at WHERE id=v_campaign_id;
    RETURN jsonb_build_object('campaign_id',v_campaign_id,'recipient_count',v_recipient_count,
        'total_matched',v_recipient_count,'audience_materialized_at',v_materialized_at,'skipped',cardinality(skipped));
END;
$body$;
REVOKE ALL ON FUNCTION public.tokko_review_bulk_campaign FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tokko_review_bulk_campaign TO service_role;

-- Reuse the existing leased checkpoint. Only read contacts needed for tag work.
CREATE FUNCTION public.tokko_finish_import_with_contacts(
    p_page_id uuid,p_owner uuid,p_contacts jsonb,p_next_cursor text,p_next_folder text,p_history_psids text[]
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $body$
DECLARE saved public.page_contact_imports;
BEGIN
    IF cardinality(p_history_psids)>100 THEN RAISE EXCEPTION 'Too many history contacts'; END IF;
    saved := public.finish_contact_import_slice(p_page_id,p_owner,p_contacts,p_next_cursor,p_next_folder);
    IF saved.page_id IS DISTINCT FROM p_page_id OR saved.page_id IS NULL THEN RAISE EXCEPTION 'Missing import checkpoint'; END IF;
    RETURN to_jsonb(saved) || jsonb_build_object('history_contacts',coalesce((
        SELECT jsonb_agg(jsonb_build_object('id',c.id,'psid',c.psid,'last_inbound_at',c.last_inbound_at))
        FROM public.contacts c WHERE c.page_id=p_page_id AND c.psid=ANY(p_history_psids)
    ),'[]'::jsonb));
END;
$body$;
REVOKE ALL ON FUNCTION public.tokko_finish_import_with_contacts FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tokko_finish_import_with_contacts TO service_role;
INSERT INTO app_private.schema_migrations(version,description)
VALUES ('20261216_001','Review recent unavailable bulk contacts and combine import checkpoint with tag lookup');
NOTIFY pgrst,'reload schema';
COMMIT;
