-- Apply only through a transaction with lock_timeout, rollback preflight and ledger checks.
DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM app_private.schema_migrations WHERE version='20261216_001')
       OR EXISTS (SELECT FROM app_private.schema_migrations WHERE version='20261216_002')
       OR NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid='public.contacts'::regclass
            AND attname='best_contact_hours' AND atttypid='jsonb'::regtype)
       OR NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid='public.campaign_delivery_failures'::regclass
            AND attname='diagnostic' AND atttypid='jsonb'::regtype)
    THEN RAISE EXCEPTION 'Check TOKKO migration compatibility'; END IF;
END $$;

CREATE TABLE app_private.shard_registry (
    node text PRIMARY KEY, project text UNIQUE NOT NULL,
    registered_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE app_private.shard_progress (
    singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
    layout text NOT NULL DEFAULT '', generation bigint NOT NULL DEFAULT 0,
    contacts_after uuid, failure_campaign uuid, failure_after uuid,
    contacts_done boolean NOT NULL DEFAULT true, failures_done boolean NOT NULL DEFAULT true,
    last_run timestamptz, moved bigint NOT NULL DEFAULT 0, mode text NOT NULL DEFAULT 'disabled',
    restricted text[] NOT NULL DEFAULT '{}', next_size_check timestamptz NOT NULL DEFAULT now()
);
INSERT INTO app_private.shard_progress DEFAULT VALUES;
CREATE TABLE app_private.shard_split_pages (
    page_id uuid PRIMARY KEY REFERENCES public.pages ON DELETE CASCADE
);
-- Only identities are queued. A worker always rereads the committed content.
CREATE TABLE app_private.shard_pending (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    contact_id uuid NOT NULL, campaign_id uuid, is_new boolean NOT NULL, prior_node text
);
CREATE TABLE app_private.shard_retired (
    node text NOT NULL, token text NOT NULL, eligible_at timestamptz NOT NULL,
    PRIMARY KEY(node,token)
);
CREATE INDEX shard_retired_due ON app_private.shard_retired(eligible_at);
REVOKE ALL ON app_private.shard_registry, app_private.shard_progress, app_private.shard_split_pages,
    app_private.shard_pending, app_private.shard_retired FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION app_private.shard_changed() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog AS $$
DECLARE before_ref text; after_ref text; cid uuid; campaign uuid; enqueue boolean;
BEGIN
    IF TG_TABLE_NAME='contacts' THEN
        IF TG_OP<>'INSERT' THEN before_ref := OLD.best_contact_hours #>> '{}'; END IF;
        IF TG_OP<>'DELETE' THEN
            after_ref := NEW.best_contact_hours #>> '{}';
            IF TG_OP='UPDATE' AND OLD.best_contact_hours IS NOT DISTINCT FROM NEW.best_contact_hours THEN RETURN NULL; END IF;
            cid := NEW.id;
            enqueue := jsonb_typeof(NEW.best_contact_hours)='array' AND NEW.best_contact_hours<>'[]'::jsonb;
        END IF;
    ELSE
        IF TG_OP<>'INSERT' THEN before_ref := OLD.diagnostic->>'_tokko'; END IF;
        IF TG_OP<>'DELETE' THEN
            IF TG_OP='UPDATE' AND OLD.diagnostic IS NOT DISTINCT FROM NEW.diagnostic THEN RETURN NULL; END IF;
            after_ref := NEW.diagnostic->>'_tokko';
            cid := NEW.contact_id; campaign := NEW.campaign_id;
            enqueue := NEW.diagnostic ? 'kind' AND after_ref IS NULL;
        END IF;
    END IF;
    IF before_ref LIKE '@t1:%' AND before_ref IS DISTINCT FROM after_ref THEN
        INSERT INTO app_private.shard_retired(node,token,eligible_at)
            VALUES(split_part(before_ref,':',2),split_part(before_ref,':',3),now()+interval '7 days')
            ON CONFLICT DO NOTHING;
    END IF;
    IF enqueue AND current_setting('tokko.shard_move',true) IS DISTINCT FROM 'on'
        AND EXISTS (SELECT FROM app_private.shard_progress WHERE mode IN ('growth','balance')) THEN
        INSERT INTO app_private.shard_pending(contact_id,campaign_id,is_new,prior_node)
        VALUES(cid,campaign,TG_OP='INSERT',CASE WHEN before_ref LIKE '@t1:%' THEN split_part(before_ref,':',2) END);
    END IF;
    RETURN NULL;
END $$;

-- This trigger runs after update_contacts_updated_at. A physical move must
-- never make a contact appear recently edited, synced or messaged.
CREATE FUNCTION app_private.shard_keep_timestamp() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
    IF current_setting('tokko.shard_move',true)='on' THEN NEW.updated_at:=OLD.updated_at; END IF;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app_private.shard_changed(), app_private.shard_keep_timestamp()
    FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER zz_shard_keep_timestamp BEFORE UPDATE OF best_contact_hours ON public.contacts
    FOR EACH ROW EXECUTE FUNCTION app_private.shard_keep_timestamp();
CREATE TRIGGER shard_contact AFTER INSERT OR UPDATE OF best_contact_hours OR DELETE ON public.contacts
    FOR EACH ROW EXECUTE FUNCTION app_private.shard_changed();
CREATE TRIGGER shard_failure AFTER INSERT OR UPDATE OF diagnostic OR DELETE ON public.campaign_delivery_failures
    FOR EACH ROW EXECUTE FUNCTION app_private.shard_changed();

CREATE FUNCTION public.tokko_shard_progress() RETURNS jsonb LANGUAGE sql SECURITY DEFINER STABLE SET search_path=pg_catalog AS $$
    SELECT jsonb_build_object('lastRun',last_run,'moved',moved,'mode',mode,'scanning',NOT (contacts_done AND failures_done),
        'registered',(SELECT count(*) FROM app_private.shard_registry),
        'usedBytes',pg_database_size(current_database()))
    FROM app_private.shard_progress
$$;
REVOKE ALL ON FUNCTION public.tokko_shard_progress() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tokko_shard_progress() TO service_role;
INSERT INTO app_private.schema_migrations(version,description)
VALUES('20261216_002','Versioned contact hours and campaign diagnostics shard routing');
NOTIFY pgrst,'reload schema';
