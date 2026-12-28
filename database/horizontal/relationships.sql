-- Coordinator only. Install in the cutover transaction after the public UNION
-- views. PostgREST cannot infer their FKs. ROWS 1 yields a nested object,
-- while the two to-many functions retain array and existence-filter semantics.
DO $$
BEGIN
    IF (SELECT count(*) FROM pg_catalog.pg_class
        WHERE relnamespace = 'public'::regnamespace AND relkind = 'v'
        AND relname IN ('contacts','contact_tags','campaign_recipients',
                        'campaign_delivery_failures','workflow_automation_states')) <> 5
    THEN RAISE EXCEPTION 'Install the horizontal public views first'; END IF;
END $$;

-- SQL-standard bodies bind schema-qualified references at definition time.
-- No function-local SET, so filters and limits can inline into the UNION.
-- Match canReadPageTag's Page rules. The app still checks user access/shares.
CREATE FUNCTION public.contact_tags(public.contacts)
RETURNS SETOF public.contact_tags
LANGUAGE sql STABLE SECURITY INVOKER
BEGIN ATOMIC
    SELECT l.* FROM public.contact_tags l JOIN public.tags t ON t.id = l.tag_id
    WHERE l.contact_id = $1.id AND (
        (t.owner_type = 'page' AND t.owner_id = $1.page_id AND (t.page_id IS NULL OR t.page_id = $1.page_id))
        OR (t.owner_type IN ('user','business') AND t.page_id = $1.page_id)
    );
END;

CREATE FUNCTION public.tags(public.contact_tags)
RETURNS SETOF public.tags ROWS 1
LANGUAGE sql STABLE SECURITY INVOKER
BEGIN ATOMIC
    SELECT t.* FROM public.tags t JOIN public.contacts c ON c.id = $1.contact_id
    WHERE t.id = $1.tag_id AND (
        (t.owner_type = 'page' AND t.owner_id = c.page_id AND (t.page_id IS NULL OR t.page_id = c.page_id))
        OR (t.owner_type IN ('user','business') AND t.page_id = c.page_id)
    );
END;

CREATE FUNCTION public.campaign_recipients(public.campaigns)
RETURNS SETOF public.campaign_recipients
LANGUAGE sql STABLE SECURITY INVOKER
BEGIN ATOMIC
    SELECT r.* FROM public.campaign_recipients r JOIN public.contacts c ON c.id = r.contact_id
    WHERE r.campaign_id = $1.id AND c.page_id = $1.page_id;
END;

CREATE FUNCTION public.campaigns(public.campaign_recipients)
RETURNS SETOF public.campaigns ROWS 1
LANGUAGE sql STABLE SECURITY INVOKER
BEGIN ATOMIC
    SELECT p.* FROM public.campaigns p JOIN public.contacts c ON c.page_id = p.page_id
    WHERE p.id = $1.campaign_id AND c.id = $1.contact_id;
END;

CREATE FUNCTION public.contacts(public.campaign_recipients)
RETURNS SETOF public.contacts ROWS 1
LANGUAGE sql STABLE SECURITY INVOKER
BEGIN ATOMIC
    SELECT c.* FROM public.contacts c JOIN public.campaigns p ON p.page_id = c.page_id
    WHERE p.id = $1.campaign_id AND c.id = $1.contact_id;
END;

CREATE FUNCTION public.contacts(public.campaign_delivery_failures)
RETURNS SETOF public.contacts ROWS 1
LANGUAGE sql STABLE SECURITY INVOKER
BEGIN ATOMIC
    SELECT c.* FROM public.contacts c JOIN public.campaigns p ON p.page_id = c.page_id
    WHERE p.id = $1.campaign_id AND c.id = $1.contact_id;
END;

CREATE FUNCTION public.workflow_automations(public.workflow_automation_states)
RETURNS SETOF public.workflow_automations ROWS 1
LANGUAGE sql STABLE SECURITY INVOKER
BEGIN ATOMIC
    SELECT a.* FROM public.workflow_automations a JOIN public.contacts c ON c.page_id = a.page_id
    WHERE a.id = $1.automation_id AND c.id = $1.contact_id;
END;

CREATE FUNCTION public.contacts(public.workflow_automation_states)
RETURNS SETOF public.contacts ROWS 1
LANGUAGE sql STABLE SECURITY INVOKER
BEGIN ATOMIC
    SELECT c.* FROM public.contacts c JOIN public.workflow_automations a ON a.page_id = c.page_id
    WHERE a.id = $1.automation_id AND c.id = $1.contact_id;
END;

REVOKE ALL ON FUNCTION
    public.contact_tags(public.contacts),
    public.tags(public.contact_tags),
    public.campaign_recipients(public.campaigns),
    public.campaigns(public.campaign_recipients),
    public.contacts(public.campaign_recipients),
    public.contacts(public.campaign_delivery_failures),
    public.workflow_automations(public.workflow_automation_states),
    public.contacts(public.workflow_automation_states)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
    public.contact_tags(public.contacts),
    public.tags(public.contact_tags),
    public.campaign_recipients(public.campaigns),
    public.campaigns(public.campaign_recipients),
    public.contacts(public.campaign_recipients),
    public.contacts(public.campaign_delivery_failures),
    public.workflow_automations(public.workflow_automation_states),
    public.contacts(public.workflow_automation_states)
TO service_role;

NOTIFY pgrst, 'reload schema';
