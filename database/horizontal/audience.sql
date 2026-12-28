-- Coordinator only, after the public views and recipient writers. The app
-- authorizes the Page and filters before calling these service-only RPCs.
CREATE FUNCTION public.tokko_horizontal_enqueue_recipients(p_campaign uuid,p_rows jsonb)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE expected integer; inserted integer; matched integer;
BEGIN
    IF jsonb_typeof(p_rows) IS DISTINCT FROM 'array' OR jsonb_array_length(p_rows) NOT BETWEEN 1 AND 500
       OR EXISTS(SELECT FROM jsonb_array_elements(p_rows) WHERE jsonb_typeof(value)<>'object'
            OR value - ARRAY['contact_id','scheduled_at','next_scheduled_at'] <> '{}'::jsonb)
       OR (SELECT count(DISTINCT (value->>'contact_id')::uuid) FROM jsonb_array_elements(p_rows))<>jsonb_array_length(p_rows)
    THEN RAISE EXCEPTION 'Invalid campaign recipient batch' USING ERRCODE='22023'; END IF;
    expected:=jsonb_array_length(p_rows);
    PERFORM 1 FROM public.campaigns c WHERE c.id=p_campaign AND c.status IN ('draft','scheduled')
        AND c.audience_materialized_at IS NULL AND c.total_recipients>=expected FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Campaign no longer accepts recipients' USING ERRCODE='40001'; END IF;
    inserted:=horizontal.route_recipients(p_campaign,NULL,p_rows,'enqueue');
    IF inserted=expected THEN RETURN inserted; END IF;

    -- A lost response can cause a replay. Do not overwrite an existing
    -- schedule or acknowledge a claim as a new pending recipient.
    SELECT count(*) INTO matched
    FROM jsonb_to_recordset(p_rows) requested(contact_id uuid,scheduled_at timestamptz,next_scheduled_at timestamptz)
    JOIN public.campaign_recipients r ON r.campaign_id=p_campaign AND r.contact_id=requested.contact_id
      AND r.status='pending' AND r.claim_token IS NULL
      AND r.scheduled_at IS NOT DISTINCT FROM requested.scheduled_at
      AND r.next_scheduled_at IS NOT DISTINCT FROM requested.next_scheduled_at;
    IF matched<>expected THEN RAISE EXCEPTION 'Conflicting recipient replay' USING ERRCODE='40001'; END IF;
    RETURN matched;
END $$;

-- A single cursor holds the selection snapshot across batches. Avoid repeated
-- OFFSET queries and never aggregate a full audience into one JSON document.
CREATE FUNCTION horizontal.enqueue_audience(p_campaign uuid,p_selection refcursor,p_require_new boolean)
RETURNS bigint LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE cid uuid; ids uuid[]:='{}'; batch jsonb; inserted integer; total bigint:=0; exhausted boolean;
BEGIN
    LOOP
        FETCH NEXT FROM p_selection INTO cid;
        exhausted:=NOT FOUND;
        IF NOT exhausted THEN ids:=array_append(ids,cid); END IF;
        IF cardinality(ids)=500 OR (exhausted AND cardinality(ids)>0) THEN
            SELECT jsonb_agg(jsonb_build_object('contact_id',id)) INTO batch FROM unnest(ids) AS u(id);
            inserted:=horizontal.route_recipients(p_campaign,NULL,batch,'enqueue');
            IF inserted IS NULL OR (p_require_new AND inserted<>cardinality(ids)) THEN
                RAISE EXCEPTION 'Incomplete campaign audience' USING ERRCODE='40001';
            END IF;
            total:=total+inserted;
            ids:='{}';
        END IF;
        EXIT WHEN exhausted;
    END LOOP;
    CLOSE p_selection;
    RETURN total;
END $$;
REVOKE ALL ON FUNCTION horizontal.enqueue_audience(uuid,refcursor,boolean) FROM PUBLIC,anon,authenticated,service_role;


CREATE OR REPLACE FUNCTION public.create_filtered_tracked_bulk_campaign(p_page_id uuid, p_created_by uuid, p_name text, p_message_text text, p_template_name text DEFAULT NULL::text, p_template_language text DEFAULT NULL::text, p_search text DEFAULT NULL::text, p_include_tag_ids uuid[] DEFAULT ARRAY[]::uuid[], p_exclude_tag_ids uuid[] DEFAULT ARRAY[]::uuid[], p_excluded_contact_ids uuid[] DEFAULT ARRAY[]::uuid[], p_date_from date DEFAULT NULL::date, p_date_to date DEFAULT NULL::date, p_date_filter_mode text DEFAULT 'include'::text, p_slice_offset integer DEFAULT 0, p_slice_limit integer DEFAULT NULL::integer)
 RETURNS TABLE(campaign_id uuid, recipient_count integer, total_matched integer, audience_materialized_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
 SET statement_timeout TO '0'
AS $function$
DECLARE
    v_selection refcursor;
    v_campaign_id UUID := pg_catalog.gen_random_uuid();
    v_total_matched BIGINT := 0;
    v_recipient_count BIGINT := 0;
    v_materialized_at TIMESTAMPTZ := clock_timestamp();
    v_slice_offset INTEGER := GREATEST(COALESCE(p_slice_offset, 0), 0);
BEGIN
    IF p_page_id IS NULL OR p_created_by IS NULL THEN
        RAISE EXCEPTION 'Page and creator are required.' USING ERRCODE = '22023';
    END IF;

    IF COALESCE(BTRIM(p_name), '') = '' OR COALESCE(BTRIM(p_message_text), '') = '' THEN
        RAISE EXCEPTION 'Campaign name and message are required.' USING ERRCODE = '22023';
    END IF;

    IF p_slice_limit IS NOT NULL AND p_slice_limit < 1 THEN
        RAISE EXCEPTION 'Slice limit must be positive.' USING ERRCODE = '22023';
    END IF;

    -- A full audience gets its exact count from the recipient insert below.
    IF p_slice_limit IS NOT NULL OR v_slice_offset > 0 THEN
        SELECT count(*) INTO v_total_matched FROM app_private.tokko_bulk_contacts(p_page_id,p_search,p_include_tag_ids,p_exclude_tag_ids,
            p_excluded_contact_ids,p_date_from,p_date_to,p_date_filter_mode);

        IF v_total_matched = 0 OR v_slice_offset >= v_total_matched THEN
            RAISE EXCEPTION 'No sendable contacts matched this selection.' USING ERRCODE = '22023';
        END IF;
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

    OPEN v_selection FOR
        SELECT contact.id FROM app_private.tokko_bulk_contacts(p_page_id,p_search,p_include_tag_ids,p_exclude_tag_ids,
            p_excluded_contact_ids,p_date_from,p_date_to,p_date_filter_mode) contact
        ORDER BY contact.last_interaction_at DESC NULLS LAST,contact.id
        OFFSET v_slice_offset LIMIT p_slice_limit;
    v_recipient_count:=horizontal.enqueue_audience(v_campaign_id,v_selection,true);
    IF v_recipient_count = 0 THEN
        RAISE EXCEPTION 'No sendable contacts matched this selection.' USING ERRCODE = '22023';
    END IF;

    IF p_slice_limit IS NULL AND v_slice_offset = 0 THEN
        v_total_matched := v_recipient_count;
    END IF;

    UPDATE public.campaigns AS campaign
    SET total_recipients = v_recipient_count::INTEGER,
        audience_materialized_at = v_materialized_at,
        updated_at = v_materialized_at
    WHERE campaign.id = v_campaign_id;

    RETURN QUERY
    SELECT
        v_campaign_id,
        v_recipient_count::INTEGER,
        v_total_matched::INTEGER,
        v_materialized_at;
END;
$function$;

CREATE OR REPLACE FUNCTION public.materialize_dynamic_campaign_audience(p_campaign_id uuid)
 RETURNS TABLE(recipient_count bigint, audience_materialized_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
 SET statement_timeout TO '0'
AS $function$
DECLARE
    v_selection refcursor;
    v_campaign public.campaigns%ROWTYPE;
    v_recipient_count BIGINT;
    v_materialized_at TIMESTAMPTZ := clock_timestamp();
BEGIN
    SELECT *
    INTO v_campaign
    FROM public.campaigns AS campaign
    WHERE campaign.id = p_campaign_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Campaign not found.' USING ERRCODE = 'P0002';
    END IF;

    IF v_campaign.audience_mode IS DISTINCT FROM 'dynamic' THEN
        RAISE EXCEPTION 'Campaign audience is not dynamic.' USING ERRCODE = '22023';
    END IF;

    IF v_campaign.audience_materialized_at IS NOT NULL THEN
        RETURN QUERY SELECT v_campaign.total_recipients::BIGINT, v_campaign.audience_materialized_at;
        RETURN;
    END IF;

    IF v_campaign.status IS NULL OR v_campaign.status NOT IN ('draft','scheduled','sending') THEN
        RAISE EXCEPTION 'Campaign no longer accepts recipients' USING ERRCODE='40001';
    END IF;
    OPEN v_selection FOR
    SELECT contact.id
    FROM public.contacts AS contact
    WHERE contact.page_id = v_campaign.page_id
      AND contact.psid IS NOT NULL
      AND contact.psid <> ''
      AND (
          v_campaign.audience_start_date IS NULL
          OR COALESCE(contact.first_interaction_at, contact.created_at) >= v_campaign.audience_start_date::TIMESTAMPTZ
      )
      AND (
          COALESCE(jsonb_array_length(v_campaign.audience_include_tag_ids), 0) = 0
          OR EXISTS (
              SELECT 1
              FROM public.contact_tags AS included_tag
              WHERE included_tag.contact_id = contact.id
                AND included_tag.tag_id::TEXT IN (
                    SELECT jsonb_array_elements_text(v_campaign.audience_include_tag_ids)
                )
          )
      )
      AND (
          COALESCE(jsonb_array_length(v_campaign.audience_exclude_tag_ids), 0) = 0
          OR NOT EXISTS (
              SELECT 1
              FROM public.contact_tags AS excluded_tag
              WHERE excluded_tag.contact_id = contact.id
                AND excluded_tag.tag_id::TEXT IN (
                    SELECT jsonb_array_elements_text(v_campaign.audience_exclude_tag_ids)
                )
          )
      );
    -- A resumed dynamic campaign may already contain pending recipients.
    PERFORM horizontal.enqueue_audience(v_campaign.id,v_selection,false);

    SELECT COUNT(*)
    INTO v_recipient_count
    FROM public.campaign_recipients AS recipient
    WHERE recipient.campaign_id = v_campaign.id;

    UPDATE public.campaigns AS campaign
    SET total_recipients = v_recipient_count::INTEGER,
        audience_materialized_at = v_materialized_at,
        updated_at = v_materialized_at
    WHERE campaign.id = v_campaign.id;

    RETURN QUERY SELECT v_recipient_count, v_materialized_at;
END;
$function$;

CREATE OR REPLACE FUNCTION public.tokko_review_bulk_campaign(p_page_id uuid, p_created_by uuid, p_name text, p_message_text text, p_template_name text, p_template_language text, p_search text, p_include_tag_ids uuid[], p_exclude_tag_ids uuid[], p_excluded_contact_ids uuid[], p_date_from date, p_date_to date, p_date_filter_mode text, p_slice_offset integer, p_slice_limit integer, p_confirm_skip integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
 SET statement_timeout TO '55s'
AS $function$
DECLARE
    prepared record;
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

    SELECT * INTO STRICT prepared FROM public.create_filtered_tracked_bulk_campaign(
        p_page_id,p_created_by,p_name,p_message_text,p_template_name,p_template_language,p_search,
        p_include_tag_ids,p_exclude_tag_ids,coalesce(p_excluded_contact_ids,'{}'::uuid[]) || skipped,
        p_date_from,p_date_to,p_date_filter_mode,0,NULL);
    RETURN to_jsonb(prepared)||jsonb_build_object('skipped',cardinality(skipped));
END;
$function$;

REVOKE ALL ON FUNCTION public.tokko_horizontal_enqueue_recipients(uuid,jsonb),
    public.create_filtered_tracked_bulk_campaign(uuid,uuid,text,text,text,text,text,uuid[],uuid[],uuid[],date,date,text,integer,integer),
    public.materialize_dynamic_campaign_audience(uuid),
    public.tokko_review_bulk_campaign(uuid,uuid,text,text,text,text,text,uuid[],uuid[],uuid[],date,date,text,integer,integer,integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tokko_horizontal_enqueue_recipients(uuid,jsonb),
    public.create_filtered_tracked_bulk_campaign(uuid,uuid,text,text,text,text,text,uuid[],uuid[],uuid[],date,date,text,integer,integer),
    public.materialize_dynamic_campaign_audience(uuid),
    public.tokko_review_bulk_campaign(uuid,uuid,text,text,text,text,text,uuid[],uuid[],uuid[],date,date,text,integer,integer,integer) TO service_role;
