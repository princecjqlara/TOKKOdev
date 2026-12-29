-- Keep the tag predicates independent of the outer contact row. An EXISTS
-- correlated on the peer branch can issue one remote query per contact.
DO $tags$
DECLARE fn regprocedure; baseline text; ddl text;
BEGIN
    FOR fn,baseline IN VALUES
        ('horizontal.bulk_members(uuid,text,uuid[],uuid[],uuid[],date,date,text)'::regprocedure,
         '8a449466528fec512d82a9e1f4f1ddd8'),
        ('app_private.tokko_bulk_contacts(uuid,text,uuid[],uuid[],uuid[],date,date,text)'::regprocedure,
         '0e4415486fec57c31b1c98fd7e726cf7')
    LOOP
        SELECT replace(pg_get_functiondef(oid),chr(13),'') INTO STRICT ddl FROM pg_proc
            WHERE oid=fn AND md5(replace(prosrc,chr(13),''))=baseline;
        ddl:=replace(ddl,$a$OR EXISTS (
                  SELECT 1 FROM public.contact_tags AS included_tag
                  WHERE included_tag.contact_id = contact.id$a$,
            $b$OR contact.id IN (
                  SELECT included_tag.contact_id FROM public.contact_tags AS included_tag
                  WHERE included_tag.contact_id IS NOT NULL$b$);
        ddl:=replace(ddl,$a$OR NOT EXISTS (
                  SELECT 1 FROM public.contact_tags AS excluded_tag
                  WHERE excluded_tag.contact_id = contact.id$a$,
            $b$OR contact.id NOT IN (
                  SELECT excluded_tag.contact_id FROM public.contact_tags AS excluded_tag
                  WHERE excluded_tag.contact_id IS NOT NULL$b$);
        IF strpos(ddl,'OR contact.id IN (')=0 OR strpos(ddl,'OR contact.id NOT IN (')=0
        THEN RAISE EXCEPTION 'Unexpected tag filters'; END IF;
        EXECUTE ddl;
    END LOOP;
END $tags$;

-- Service only. The application checks Page membership and tag visibility.
-- Filter the two ordered prefixes before merging. For filtered audiences
-- materialize only sorting keys and hydrate the selected IDs in the same snapshot.
CREATE FUNCTION public.tokko_contact_window(p_page uuid,p_offset integer,p_limit integer,
    p_count boolean,p_tags boolean,p_search text,p_include uuid[],p_exclude uuid[],
    p_from date,p_to date,p_mode text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path=pg_catalog SET statement_timeout='25s' AS $$
DECLARE
    excluded int; ids uuid[]; total bigint; items jsonb; links jsonb:='[]'; take bigint;
BEGIN
    IF p_page IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000
       OR p_offset IS NULL OR p_offset<0 OR p_mode NOT IN ('include','exclude')
    THEN RAISE EXCEPTION 'Invalid contact window' USING ERRCODE='22023'; END IF;
    PERFORM horizontal.assert_layout();
    excluded:=horizontal.online_exclusion();
    take:=p_offset::bigint+p_limit;
    IF coalesce(p_search,'')='' AND coalesce(cardinality(p_include),0)=0
        AND coalesce(cardinality(p_exclude),0)=0 AND p_from IS NULL AND p_to IS NULL THEN
        SELECT array_agg(id ORDER BY last_interaction_at DESC NULLS LAST,id) INTO ids FROM (
            (SELECT id,last_interaction_at FROM horizontal.live_contacts WHERE page_id=p_page
                ORDER BY last_interaction_at DESC NULLS LAST,id LIMIT take)
            UNION ALL
            (SELECT id,last_interaction_at FROM horizontal_peer.live_contacts
                WHERE page_id=p_page AND bucket<>excluded
                ORDER BY last_interaction_at DESC NULLS LAST,id LIMIT take)
            ORDER BY last_interaction_at DESC NULLS LAST,id OFFSET p_offset LIMIT p_limit
        ) windowed;
        IF p_count THEN
            SELECT (SELECT count(*) FROM horizontal.live_contacts WHERE page_id=p_page)
                + CASE WHEN excluded=-1 THEN coalesce((SELECT n FROM horizontal_peer.page_counts WHERE page_id=p_page),0)
                    ELSE (SELECT count(*) FROM horizontal_peer.live_contacts WHERE page_id=p_page AND bucket<>excluded) END
            INTO total;
        END IF;
    ELSE
        WITH matched AS MATERIALIZED (
            SELECT id,last_interaction_at FROM horizontal.bulk_members(
                p_page,p_search,p_include,p_exclude,'{}',p_from,p_to,p_mode)
        )
        SELECT ARRAY(SELECT id FROM matched ORDER BY last_interaction_at DESC NULLS LAST,id OFFSET p_offset LIMIT p_limit),
            CASE WHEN p_count THEN (SELECT count(*) FROM matched) END INTO ids,total;
    END IF;
    IF coalesce(cardinality(ids),0)=0 THEN
        RETURN jsonb_build_object('items','[]'::jsonb,'total',total,'links',links);
    END IF;
    SELECT jsonb_agg(to_jsonb(c) ORDER BY c.last_interaction_at DESC NULLS LAST,c.id)
        INTO items FROM public.contacts c WHERE c.page_id=p_page AND c.id=ANY(ids);
    IF jsonb_array_length(items) IS DISTINCT FROM cardinality(ids) THEN
        RAISE EXCEPTION 'Incomplete contact window' USING ERRCODE='40001';
    END IF;
    IF p_tags THEN
        SELECT coalesce(jsonb_agg(jsonb_build_object('contact_id',contact_id,'tag_id',tag_id,'created_by',created_by)
            ORDER BY contact_id,tag_id),'[]'::jsonb) INTO links FROM public.contact_tags WHERE contact_id=ANY(ids);
    END IF;
    RETURN jsonb_build_object('items',items,'total',total,'links',links);
END $$;
REVOKE ALL ON FUNCTION public.tokko_contact_window(uuid,int,int,boolean,boolean,text,uuid[],uuid[],date,date,text)
    FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tokko_contact_window(uuid,int,int,boolean,boolean,text,uuid[],uuid[],date,date,text)
    TO service_role;
