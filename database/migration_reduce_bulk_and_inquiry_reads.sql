BEGIN;

DO $$
BEGIN
    IF (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid='public.create_filtered_tracked_bulk_campaign(uuid,uuid,text,text,text,text,text,uuid[],uuid[],uuid[],date,date,text,integer,integer)'::regprocedure) IS DISTINCT FROM 'd810c33c6e9c7e6afceaa3c79d389d4b' THEN
        RAISE EXCEPTION 'Unexpected baseline for create_filtered_tracked_bulk_campaign';
    END IF;
    IF (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid='public.record_tokko_inquiry_events(uuid,uuid,jsonb,boolean)'::regprocedure) IS DISTINCT FROM '9197bc68e283762930466bd5b9462440' THEN
        RAISE EXCEPTION 'Unexpected baseline for record_tokko_inquiry_events';
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public.create_filtered_tracked_bulk_campaign(
    p_page_id UUID,
    p_created_by UUID,
    p_name TEXT,
    p_message_text TEXT,
    p_template_name TEXT DEFAULT NULL,
    p_template_language TEXT DEFAULT NULL,
    p_search TEXT DEFAULT NULL,
    p_include_tag_ids UUID[] DEFAULT ARRAY[]::UUID[],
    p_exclude_tag_ids UUID[] DEFAULT ARRAY[]::UUID[],
    p_excluded_contact_ids UUID[] DEFAULT ARRAY[]::UUID[],
    p_date_from DATE DEFAULT NULL,
    p_date_to DATE DEFAULT NULL,
    p_date_filter_mode TEXT DEFAULT 'include',
    p_slice_offset INTEGER DEFAULT 0,
    p_slice_limit INTEGER DEFAULT NULL
)
RETURNS TABLE (
    campaign_id UUID,
    recipient_count INTEGER,
    total_matched INTEGER,
    audience_materialized_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp, extensions
SET statement_timeout = 0
AS $$
DECLARE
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
        SELECT COUNT(*)
        INTO v_total_matched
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
                  SELECT 1
                  FROM public.contact_tags AS included_tag
                  WHERE included_tag.contact_id = contact.id
                    AND included_tag.tag_id = ANY(p_include_tag_ids)
              )
          )
          AND (
              COALESCE(CARDINALITY(p_exclude_tag_ids), 0) = 0
              OR NOT EXISTS (
                  SELECT 1
                  FROM public.contact_tags AS excluded_tag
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

    INSERT INTO public.campaign_recipients (campaign_id, contact_id, status)
    SELECT v_campaign_id, selected.id, 'pending'
    FROM (
        SELECT contact.id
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
          )
        ORDER BY contact.last_interaction_at DESC NULLS LAST, contact.id
        OFFSET v_slice_offset
        LIMIT p_slice_limit
    ) AS selected;

    GET DIAGNOSTICS v_recipient_count = ROW_COUNT;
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
$$;

CREATE OR REPLACE FUNCTION public.record_tokko_inquiry_events(p_page UUID,p_contact UUID,p_events JSONB,p_new_contact BOOLEAN DEFAULT FALSE)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE contact_created_at TIMESTAMPTZ; cfg public.tokko_insight_settings; item JSONB; at_time TIMESTAMPTZ; mid TEXT; event_kind TEXT;
 event_source TEXT; event_stage TEXT; actor UUID; basis TEXT; inserted INTEGER:=0; invalid INTEGER:=0; historical INTEGER:=0; changed INTEGER:=0; affected INTEGER; ack RECORD;
BEGIN
 IF jsonb_typeof(p_events) IS DISTINCT FROM 'array' OR jsonb_array_length(p_events)>100 THEN RAISE EXCEPTION 'Invalid event batch'; END IF;
 SELECT created_at INTO contact_created_at FROM public.contacts WHERE id=p_contact AND page_id=p_page;
 IF NOT FOUND THEN RAISE EXCEPTION 'Contact is outside Page scope' USING ERRCODE='42501'; END IF;
 SELECT * INTO cfg FROM public.tokko_insight_settings WHERE page_id=p_page;
 IF NOT FOUND THEN
  INSERT INTO public.tokko_insight_settings(page_id,started_at) SELECT p_page,started_at FROM app_private.tokko_insight_config ON CONFLICT DO NOTHING;
  SELECT * INTO cfg FROM public.tokko_insight_settings WHERE page_id=p_page;
 END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(p_events) LOOP
  mid:=nullif(item->>'message_id',''); event_kind:=item->>'kind'; event_source:=coalesce(item->>'source','messenger');
  event_stage:=nullif(item->>'stage',''); basis:=coalesce(item->>'time_basis','provider'); actor:=NULL;
  IF mid IS NULL OR length(mid)>500 OR event_kind IS NULL OR event_kind NOT IN ('inbound','outbound','stage') OR event_source NOT IN ('messenger','manual','campaign','automation','welcome') OR basis NOT IN ('provider','accepted_send') THEN invalid:=invalid+1;CONTINUE;END IF;
  IF (event_kind='stage' AND (event_stage IS NULL OR event_stage NOT IN ('qualified','converted','unqualified','lost','order_created'))) OR (event_kind<>'stage' AND event_stage IS NOT NULL) THEN invalid:=invalid+1;CONTINUE;END IF;
  BEGIN at_time:=(item->>'occurred_at')::timestamptz; EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN at_time:=NULL;END;
  IF at_time IS NULL OR at_time>clock_timestamp() THEN invalid:=invalid+1;CONTINUE;END IF;
  IF at_time<cfg.started_at THEN historical:=historical+1;CONTINUE;END IF;
  IF event_kind='outbound' THEN
   SELECT source_type,actor_user_id INTO ack FROM public.outbound_message_events WHERE page_id=p_page AND contact_id=p_contact AND message_id=mid;
   IF FOUND THEN event_source:=ack.source_type;actor:=ack.actor_user_id;END IF;
   -- A bulk send alone never creates a tracked inquiry or fills the event store
   -- for the historical audience. Its later echo remains correctly attributed.
   IF event_source='campaign' AND NOT EXISTS(SELECT 1 FROM public.tokko_inquiry_events WHERE page_id=p_page AND contact_id=p_contact AND kind='inbound') THEN CONTINUE;END IF;
  END IF;
  INSERT INTO public.tokko_inquiry_events AS saved(page_id,contact_id,event_key,message_id,kind,source,stage,occurred_at,time_basis,actor_user_id,new_contact,returning_after_days)
  VALUES(p_page,p_contact,'message:'||mid,mid,event_kind,event_source,event_stage,at_time,basis,actor,event_kind='inbound' AND (coalesce(p_new_contact,FALSE) OR
   (coalesce(item->>'collector'='saved_history',FALSE) AND coalesce(contact_created_at>=cfg.started_at,FALSE))),cfg.returning_after_days)
  ON CONFLICT(page_id,event_key) DO UPDATE SET
   source=CASE WHEN saved.source='messenger' THEN EXCLUDED.source ELSE saved.source END,
   actor_user_id=coalesce(saved.actor_user_id,EXCLUDED.actor_user_id),
   occurred_at=CASE WHEN saved.time_basis='accepted_send' AND EXCLUDED.time_basis='provider' THEN EXCLUDED.occurred_at ELSE saved.occurred_at END,
   time_basis=CASE WHEN EXCLUDED.time_basis='provider' THEN 'provider' ELSE saved.time_basis END,
   new_contact=saved.new_contact OR EXCLUDED.new_contact
  WHERE saved.contact_id=EXCLUDED.contact_id AND saved.kind=EXCLUDED.kind
   AND ROW(saved.source,saved.actor_user_id,saved.occurred_at,saved.time_basis,saved.new_contact)
    IS DISTINCT FROM ROW(
     CASE WHEN saved.source='messenger' THEN EXCLUDED.source ELSE saved.source END,
     coalesce(saved.actor_user_id,EXCLUDED.actor_user_id),
     CASE WHEN saved.time_basis='accepted_send' AND EXCLUDED.time_basis='provider' THEN EXCLUDED.occurred_at ELSE saved.occurred_at END,
     CASE WHEN EXCLUDED.time_basis='provider' THEN 'provider' ELSE saved.time_basis END,
     saved.new_contact OR EXCLUDED.new_contact);
  GET DIAGNOSTICS affected=ROW_COUNT;
  changed:=changed+affected;
  inserted:=inserted+1;
 END LOOP;
 -- Duplicate events retain accepted-count semantics without rewriting rows.
 IF inserted+invalid+historical>0 AND (changed+invalid+historical>0
  OR cfg.last_received_at IS NULL OR cfg.last_received_at<clock_timestamp()-INTERVAL '1 minute') THEN
 UPDATE public.tokko_insight_settings SET last_received_at=clock_timestamp(),
  last_event_at=CASE WHEN changed>0 THEN
   (SELECT occurred_at FROM public.tokko_inquiry_events WHERE page_id=p_page ORDER BY occurred_at DESC LIMIT 1)
   ELSE last_event_at END,
  invalid_events=invalid_events+invalid,historical_events_ignored=historical_events_ignored+historical WHERE page_id=p_page;
 END IF;
 RETURN jsonb_build_object('accepted',inserted,'invalid',invalid,'historical_ignored',historical);
END;$$;

INSERT INTO app_private.schema_migrations(version,description) VALUES ('20261205_001','Reduce bulk audience and inquiry ingestion database reads');

COMMIT;
