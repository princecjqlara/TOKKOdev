-- Coordinator only. Install in the cutover transaction after compat, writes,
-- receipts, mutations and insights, before enabling either owner's writers.
-- Preserve native primary FKs. These checks cover both owners, including
-- DB2 where pages, tags, campaigns, workflows and users are not replicated.
DO $$
BEGIN
    IF EXISTS(SELECT FROM unnest(ARRAY['contacts','contact_tags','workflow_automation_states',
        'outbound_message_events','tokko_inquiry_events','campaign_recipients','campaign_delivery_failures']) t
        WHERE NOT EXISTS(SELECT FROM pg_class c JOIN pg_trigger g ON g.tgrelid=c.oid
            WHERE c.relnamespace='public'::regnamespace AND c.relname=t AND c.relkind='v'
            AND g.tgname='owner_mutation' AND g.tgenabled='O'))
    THEN RAISE EXCEPTION 'Install routed public views and mutation triggers first'; END IF;
    PERFORM horizontal.assert_layout();
END $$;

-- Shared lock for ordinary writes. Parent deletion takes an exclusive lock
-- before opening the FDW read snapshot. A busy parent operation is retryable.
CREATE FUNCTION horizontal.lock_parents(destructive boolean) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE extension_schema name; in_use boolean;
BEGIN
    IF NOT destructive THEN
        IF NOT pg_try_advisory_xact_lock_shared(290126,611) THEN
            RAISE EXCEPTION 'Shared record deletion in progress' USING ERRCODE='40001';
        END IF;
        RETURN;
    END IF;
    -- Reentrant trigger calls and multirow statements share the first lock.
    IF EXISTS(SELECT FROM pg_locks WHERE pid=pg_backend_pid() AND locktype='advisory'
        AND classid=290126 AND objid=611 AND objsubid=2 AND mode='ExclusiveLock' AND granted)
    THEN RETURN; END IF;
    IF NOT pg_try_advisory_xact_lock(290126,611) THEN
        RAISE EXCEPTION 'Shared records are being written' USING ERRCODE='40001';
    END IF;
    -- postgres_fdw retains one repeatable-read snapshot for the transaction.
    -- Never cascade using a stale snapshot acquired before the exclusive fence.
    IF EXISTS(SELECT FROM pg_foreign_server WHERE srvname='tokko_horizontal_store') THEN
        SELECT n.nspname INTO STRICT extension_schema FROM pg_extension e
            JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='postgres_fdw';
        EXECUTE format('SELECT EXISTS(SELECT FROM %I.postgres_fdw_get_connections()
            WHERE server_name=''tokko_horizontal_store'')',extension_schema) INTO in_use;
        IF in_use OR current_setting('transaction_isolation')<>'read committed' THEN
            RAISE EXCEPTION 'Start deletion in a fresh read committed transaction' USING ERRCODE='40001';
        END IF;
    END IF;
    PERFORM horizontal.assert_layout();
END $$;

CREATE FUNCTION horizontal.lock_page(p_page uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
    PERFORM 1 FROM public.pages WHERE id=p_page FOR KEY SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Missing Page' USING ERRCODE='23503'; END IF;
END $$;
CREATE FUNCTION horizontal.lock_actor(p_user uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
    IF p_user IS NULL THEN RETURN; END IF;
    PERFORM 1 FROM public.users WHERE id=p_user FOR KEY SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Missing actor' USING ERRCODE='23503'; END IF;
END $$;

-- Keep the original handlers private. All callers (including imports and
-- messaging checkpoints) use the same signatures with parent validation.
ALTER FUNCTION horizontal.route_contacts(uuid,jsonb,text) RENAME TO apply_routed_contacts;
CREATE FUNCTION horizontal.route_contacts(p_page uuid,p_rows jsonb,p_mode text)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
    PERFORM horizontal.lock_parents(false);
    PERFORM horizontal.lock_page(p_page);
    RETURN horizontal.apply_routed_contacts(p_page,p_rows,p_mode);
END $$;
ALTER FUNCTION public.tokko_horizontal_upsert_children(text,jsonb,boolean) SET SCHEMA horizontal;
REVOKE ALL ON FUNCTION horizontal.tokko_horizontal_upsert_children(text,jsonb,boolean) FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION public.tokko_horizontal_upsert_children(p_relation text,p_rows jsonb,p_ignore_duplicates boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE item record;
BEGIN
    IF jsonb_typeof(p_rows) IS DISTINCT FROM 'array' OR jsonb_array_length(p_rows)>500
        OR p_relation IS NULL OR p_relation NOT IN ('contact_tags','workflow_automation_states','outbound_message_events')
    THEN RAISE EXCEPTION 'Invalid contact child batch'; END IF;
    PERFORM horizontal.lock_parents(false);
    FOR item IN WITH scoped AS MATERIALIZED (
        SELECT c.id,c.page_id FROM public.contacts c WHERE c.id=ANY(
            ARRAY(SELECT (value->>'contact_id')::uuid FROM jsonb_array_elements(p_rows))))
        SELECT DISTINCT coalesce(c.page_id,x.page_id) AS page,x.tag_id,x.automation_id,x.actor_user_id,x.created_by,
            (x.contact_id IS NOT NULL AND c.id IS NULL) OR
            (x.contact_id IS NULL AND p_relation<>'outbound_message_events') OR
            (x.page_id IS NOT NULL AND c.page_id IS NOT NULL AND x.page_id<>c.page_id) AS invalid
        FROM jsonb_to_recordset(p_rows) x(contact_id uuid,page_id uuid,tag_id uuid,automation_id uuid,
            actor_user_id uuid,created_by uuid) LEFT JOIN scoped c ON c.id=x.contact_id
        ORDER BY 1,2,3,4,5
    LOOP
        IF item.invalid THEN RAISE EXCEPTION 'Contact outside Page scope' USING ERRCODE='23503'; END IF;
        PERFORM horizontal.lock_page(item.page);
        IF p_relation='contact_tags' THEN
            PERFORM 1 FROM public.tags t WHERE t.id=item.tag_id AND (
                (t.owner_type='page' AND t.owner_id=item.page AND (t.page_id IS NULL OR t.page_id=item.page))
                OR (t.owner_type IN ('user','business') AND t.page_id=item.page)) FOR SHARE;
            IF NOT FOUND THEN RAISE EXCEPTION 'Tag outside Page scope' USING ERRCODE='23503'; END IF;
            PERFORM horizontal.lock_actor(item.created_by);
        ELSIF p_relation='workflow_automation_states' THEN
            PERFORM 1 FROM public.workflow_automations a WHERE a.id=item.automation_id AND a.page_id=item.page FOR SHARE;
            IF NOT FOUND THEN RAISE EXCEPTION 'Automation outside Page scope' USING ERRCODE='23503'; END IF;
        ELSE
            PERFORM horizontal.lock_actor(item.actor_user_id);
        END IF;
    END LOOP;
    RETURN horizontal.tokko_horizontal_upsert_children(p_relation,p_rows,p_ignore_duplicates);
END $$;
ALTER FUNCTION horizontal.route_recipients(uuid,uuid,jsonb,text) RENAME TO apply_routed_recipients;
CREATE FUNCTION horizontal.route_recipients(p_campaign uuid,p_token uuid,p_rows jsonb,p_mode text)
RETURNS integer LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE page uuid;
BEGIN
    PERFORM horizontal.lock_parents(false);
    SELECT page_id INTO page FROM public.campaigns WHERE id=p_campaign FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Missing campaign' USING ERRCODE='23503'; END IF;
    PERFORM horizontal.lock_page(page);
    -- The existing router verifies every recipient belongs to this Page.
    RETURN horizontal.apply_routed_recipients(p_campaign,p_token,p_rows,p_mode);
END $$;
ALTER FUNCTION horizontal.route_insight(uuid,uuid,text,jsonb) RENAME TO apply_routed_insight;
CREATE FUNCTION horizontal.route_insight(p_page uuid,p_contact uuid,p_operation text,p_item jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE actor uuid;
BEGIN
    PERFORM horizontal.lock_parents(false);
    PERFORM horizontal.lock_page(p_page);
    IF p_operation='events' THEN
        FOR actor IN SELECT value::uuid FROM jsonb_each_text(p_item->'campaigns') WHERE value IS NOT NULL
            UNION SELECT e.actor_user_id FROM public.outbound_message_events e
            WHERE e.page_id=p_page AND e.contact_id=p_contact AND e.actor_user_id IS NOT NULL
                AND e.message_id=ANY(ARRAY(SELECT value->>'message_id' FROM jsonb_array_elements(p_item->'events')
                    WHERE value->>'kind'='outbound')) ORDER BY 1
        LOOP
            PERFORM horizontal.lock_actor(actor);
        END LOOP;
    END IF;
    RETURN horizontal.apply_routed_insight(p_page,p_contact,p_operation,p_item);
END $$;

-- Restrict destructive changes before native primary cascades fire. A Page
-- with contacts must first have those contacts explicitly reconciled.
CREATE FUNCTION horizontal.parent_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
    IF TG_OP='UPDATE' THEN
        IF OLD.id IS DISTINCT FROM NEW.id OR
            (TG_TABLE_NAME IN ('campaigns','workflow_automations','tags')
                AND to_jsonb(OLD)->'page_id' IS DISTINCT FROM to_jsonb(NEW)->'page_id') OR
            (TG_TABLE_NAME='tags' AND (to_jsonb(OLD)->'owner_id' IS DISTINCT FROM to_jsonb(NEW)->'owner_id'
                OR to_jsonb(OLD)->'owner_type' IS DISTINCT FROM to_jsonb(NEW)->'owner_type'))
        THEN RAISE EXCEPTION 'Shared record cannot change owner' USING ERRCODE='23503'; END IF;
        RETURN NEW;
    END IF;
    PERFORM horizontal.lock_parents(true);
    CASE TG_TABLE_NAME
    WHEN 'pages' THEN
        IF OLD.campaign_delivery_lease_until>clock_timestamp() OR OLD.messaging_auto_tag_lease_until>clock_timestamp()
           OR EXISTS(SELECT FROM public.contacts WHERE page_id=OLD.id)
        THEN RAISE EXCEPTION 'Page has active work or contacts' USING ERRCODE='23503'; END IF;
        DELETE FROM horizontal.page_outbound_events WHERE page_id=OLD.id;
    WHEN 'campaigns' THEN
        IF OLD.status IN ('sending','scheduled') OR OLD.loop_status='active' OR EXISTS(
            SELECT FROM public.campaign_recipients WHERE campaign_id=OLD.id AND
               (status IS NULL OR status NOT IN ('sent','failed') OR claim_token IS NOT NULL OR claimed_at IS NOT NULL))
        THEN RAISE EXCEPTION 'Campaign has queued or claimed recipients' USING ERRCODE='23503'; END IF;
        DELETE FROM public.campaign_recipients WHERE campaign_id=OLD.id;
        DELETE FROM public.campaign_delivery_failures WHERE campaign_id=OLD.id;
    WHEN 'tags' THEN
        DELETE FROM public.contact_tags WHERE tag_id=OLD.id;
    WHEN 'workflow_automations' THEN
        DELETE FROM public.workflow_automation_states WHERE automation_id=OLD.id;
    WHEN 'users' THEN
        UPDATE public.contact_tags SET created_by=NULL WHERE created_by=OLD.id;
        UPDATE public.tokko_inquiry_events SET actor_user_id=NULL WHERE actor_user_id=OLD.id;
        UPDATE public.outbound_message_events SET actor_user_id=NULL WHERE actor_user_id=OLD.id AND contact_id IS NOT NULL;
        UPDATE horizontal.page_outbound_events SET actor_user_id=NULL WHERE actor_user_id=OLD.id;
    ELSE RAISE EXCEPTION 'Unexpected parent';
    END CASE;
    RETURN OLD;
END $$;
CREATE TRIGGER owner_parent BEFORE DELETE OR UPDATE OF id ON public.pages
    FOR EACH ROW EXECUTE FUNCTION horizontal.parent_change();
CREATE TRIGGER owner_parent BEFORE DELETE OR UPDATE OF id,page_id ON public.campaigns
    FOR EACH ROW EXECUTE FUNCTION horizontal.parent_change();
CREATE TRIGGER owner_parent BEFORE DELETE OR UPDATE OF id,page_id,owner_type,owner_id ON public.tags
    FOR EACH ROW EXECUTE FUNCTION horizontal.parent_change();
CREATE TRIGGER owner_parent BEFORE DELETE OR UPDATE OF id,page_id ON public.workflow_automations
    FOR EACH ROW EXECUTE FUNCTION horizontal.parent_change();
CREATE TRIGGER owner_parent BEFORE DELETE OR UPDATE OF id ON public.users
    FOR EACH ROW EXECUTE FUNCTION horizontal.parent_change();

-- The alphabetically earlier INSTEAD trigger validates changes before
-- owner_mutation applies the exact preimage on the destination.
CREATE FUNCTION horizontal.guard_public_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
    PERFORM horizontal.lock_parents(false);
    IF TG_OP='UPDATE' THEN
        IF TG_TABLE_NAME='campaign_recipients' THEN
            -- Claims and terminal receipts operate on owner tables under
            -- their own token checks. Only an unclaimed re-arm or a release
            -- of the exact old claim is supported through this public view.
            IF (OLD.status,OLD.claim_token,OLD.claimed_at) IS DISTINCT FROM
                (NEW.status,NEW.claim_token,NEW.claimed_at)
                AND (NEW.status IS DISTINCT FROM 'pending' OR NEW.claim_token IS NOT NULL
                    OR NEW.claimed_at IS NOT NULL OR NOT (
                        (OLD.status='processing' AND OLD.claim_token IS NOT NULL AND OLD.claimed_at IS NOT NULL)
                        OR (OLD.status IN ('sent','failed') AND OLD.claim_token IS NULL AND OLD.claimed_at IS NULL)
                    ))
            THEN RAISE EXCEPTION 'Use the owner claim or receipt operation' USING ERRCODE='23503'; END IF;
        ELSIF TG_TABLE_NAME='contact_tags' THEN
            PERFORM horizontal.lock_actor(NEW.created_by);
        ELSIF TG_TABLE_NAME IN ('outbound_message_events','tokko_inquiry_events') THEN
            PERFORM horizontal.lock_actor(NEW.actor_user_id);
        END IF;
        RETURN NEW;
    END IF;
    IF TG_TABLE_NAME='campaign_recipients' THEN
        IF OLD.status IS NULL OR OLD.status NOT IN ('sent','failed') OR OLD.claim_token IS NOT NULL OR OLD.claimed_at IS NOT NULL
        THEN RAISE EXCEPTION 'Queued or claimed recipient cannot be removed' USING ERRCODE='23503'; END IF;
    ELSIF TG_TABLE_NAME='contacts' THEN
        IF EXISTS(SELECT FROM public.campaign_recipients WHERE contact_id=OLD.id
            AND (status IS NULL OR status NOT IN ('sent','failed') OR claim_token IS NOT NULL OR claimed_at IS NOT NULL))
        THEN RAISE EXCEPTION 'Contact has queued or claimed recipients' USING ERRCODE='23503'; END IF;
        DELETE FROM public.campaign_recipients WHERE contact_id=OLD.id;
        DELETE FROM public.campaign_delivery_failures WHERE contact_id=OLD.id;
        DELETE FROM public.contact_tags WHERE contact_id=OLD.id;
        DELETE FROM public.workflow_automation_states WHERE contact_id=OLD.id;
        DELETE FROM public.tokko_inquiry_events WHERE contact_id=OLD.id;
        DELETE FROM app_private.contact_interaction_hourly_stats WHERE contact_id=OLD.id;
        -- ON DELETE SET NULL for outbound attribution. Preserve the original
        -- message identity and fail the entire request on a conflicting ID.
        WITH archived AS (DELETE FROM public.outbound_message_events WHERE contact_id=OLD.id RETURNING *)
        INSERT INTO horizontal.page_outbound_events(id,page_id,contact_id,message_id,source_type,source_id,
            source_name,actor_user_id,actor_name,message_kind,sent_at,created_at)
            SELECT id,page_id,NULL,message_id,source_type,source_id,source_name,
                actor_user_id,actor_name,message_kind,sent_at,created_at FROM archived;
    END IF;
    RETURN OLD;
END $$;
DO $$
DECLARE t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['contacts','campaign_recipients','contact_tags','outbound_message_events','tokko_inquiry_events']
    LOOP
        EXECUTE format('CREATE TRIGGER guard_owner INSTEAD OF UPDATE OR DELETE ON public.%I
            FOR EACH ROW EXECUTE FUNCTION horizontal.guard_public_change()',t);
    END LOOP;
END $$;

CREATE FUNCTION public.tokko_horizontal_delete_contacts(p_page uuid,p_ids uuid[])
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE n int;
BEGIN
    IF p_page IS NULL OR coalesce(cardinality(p_ids),0)=0
        OR cardinality(p_ids)<>(SELECT count(DISTINCT id) FROM unnest(p_ids) id)
    THEN RAISE EXCEPTION 'Invalid contact selection' USING ERRCODE='22023'; END IF;
    PERFORM horizontal.lock_parents(true);
    PERFORM horizontal.lock_page(p_page);
    IF (SELECT count(*) FROM public.contacts WHERE page_id=p_page AND id=ANY(p_ids))<>cardinality(p_ids)
    THEN RAISE EXCEPTION 'Contacts changed or left Page' USING ERRCODE='23503'; END IF;
    IF EXISTS(SELECT FROM public.campaign_recipients WHERE contact_id=ANY(p_ids)
        AND (status IS NULL OR status NOT IN ('sent','failed') OR claim_token IS NOT NULL OR claimed_at IS NOT NULL))
    THEN RAISE EXCEPTION 'Contact has queued or claimed recipients' USING ERRCODE='23503'; END IF;
    DELETE FROM public.contacts WHERE page_id=p_page AND id=ANY(p_ids);
    GET DIAGNOSTICS n=ROW_COUNT;
    IF n<>cardinality(p_ids) THEN RAISE EXCEPTION 'Contact selection changed' USING ERRCODE='40001'; END IF;
    RETURN n;
END $$;
REVOKE DELETE ON public.contacts FROM service_role;
REVOKE ALL ON FUNCTION horizontal.lock_parents(boolean),horizontal.lock_page(uuid),horizontal.lock_actor(uuid),
    horizontal.guard_public_change(),horizontal.parent_change(),horizontal.route_contacts(uuid,jsonb,text),
    horizontal.route_recipients(uuid,uuid,jsonb,text),horizontal.route_insight(uuid,uuid,text,jsonb),
    horizontal.apply_routed_contacts(uuid,jsonb,text),horizontal.apply_routed_recipients(uuid,uuid,jsonb,text),
    horizontal.apply_routed_insight(uuid,uuid,text,jsonb) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.tokko_horizontal_upsert_children(text,jsonb,boolean),
    public.tokko_horizontal_delete_contacts(uuid,uuid[]) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tokko_horizontal_upsert_children(text,jsonb,boolean),
    public.tokko_horizontal_delete_contacts(uuid,uuid[]) TO service_role;
NOTIFY pgrst,'reload schema';
