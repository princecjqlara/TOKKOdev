-- Primary only. Requires a dedicated TLS verified postgres_fdw mapping to
-- tokko_store.contact_profiles as tokko_operator.remote_profiles.
-- Keep routing / audience columns on the PK row to preserve all seven FKs.
DO $$
BEGIN
    IF (SELECT max(version) FROM app_private.schema_migrations) IS DISTINCT FROM '20261228_003'
      OR NOT EXISTS (SELECT FROM app_private.shard_progress WHERE mode='directory' AND indexing)
      OR NOT pg_try_advisory_xact_lock(hashtextextended('tokko.shards.auto',0))
      OR NOT EXISTS(SELECT FROM app_private.shard_registry WHERE node='db2')
      OR EXISTS(SELECT FROM public.contacts WHERE jsonb_typeof(best_contact_hours)='string')
      OR to_regclass('tokko_operator.remote_profiles') IS NULL
    THEN RAISE EXCEPTION 'Profile migration baseline mismatch'; END IF;
END $$;
ALTER TABLE public.contacts ADD COLUMN profile_version uuid;
ALTER TABLE public.contacts ADD CONSTRAINT contact_profile_owner CHECK (
    profile_version IS NULL OR (page_id IS NOT NULL AND profile_pic IS NULL
        AND best_contact_hours IS NULL AND best_contact_confidence IS NULL AND interaction_count IS NULL)
) NOT VALID;

CREATE TABLE tokko_operator.profile_control (
    singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
    mode text NOT NULL DEFAULT 'off' CHECK(mode IN ('off','split','restore')),
    readers_verified boolean NOT NULL DEFAULT false,
    activated boolean NOT NULL DEFAULT false,
    cursor_id uuid,
    next_scan timestamptz NOT NULL DEFAULT now(),
    last_run timestamptz, moved bigint NOT NULL DEFAULT 0,
    restored bigint NOT NULL DEFAULT 0
);
INSERT INTO tokko_operator.profile_control DEFAULT VALUES;
CREATE TABLE tokko_operator.profile_retired(
    version uuid PRIMARY KEY, eligible_at timestamptz NOT NULL DEFAULT now()+interval '24 hours'
);
CREATE INDEX profile_retired_expiry ON tokko_operator.profile_retired(eligible_at);
REVOKE ALL ON TABLE tokko_operator.profile_control,tokko_operator.profile_retired FROM PUBLIC,anon,authenticated,service_role;

-- A regular edit returns ownership to the primary with the full previous
-- profile merged into the edit. The next pass rebalances the same stable ID.
-- Never synthesize a blank profile on timeout, stale locator or owner mismatch.
CREATE FUNCTION tokko_operator.profile_edit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE previous public.contacts;
BEGIN
    IF TG_OP='INSERT' THEN
        IF NEW.profile_version IS NOT NULL THEN RAISE EXCEPTION 'Managed profile locator'; END IF;
        RETURN NEW;
    END IF;
    IF TG_OP='DELETE' THEN
        IF OLD.profile_version IS NOT NULL THEN
            INSERT INTO tokko_operator.profile_retired(version) VALUES(OLD.profile_version);
        END IF;
        RETURN OLD;
    END IF;
    IF (OLD.id,OLD.page_id,OLD.psid) IS DISTINCT FROM (NEW.id,NEW.page_id,NEW.psid)
       AND (OLD.profile_version IS NOT NULL OR NEW.profile_version IS NOT NULL)
    THEN RAISE EXCEPTION 'Cannot change remote contact identity'; END IF;
    IF NEW.profile_version IS DISTINCT FROM OLD.profile_version THEN
        IF current_setting('tokko.profile_job',true) IS DISTINCT FROM 'on'
            OR current_setting('tokko.shard_move',true) IS DISTINCT FROM 'on'
            OR session_user<>'postgres'
        THEN RAISE EXCEPTION 'Managed profile locator'; END IF;
        IF OLD.profile_version IS NOT NULL THEN
            INSERT INTO tokko_operator.profile_retired(version) VALUES(OLD.profile_version);
        END IF;
        NEW.updated_at:=OLD.updated_at;
        RETURN NEW;
    END IF;
    IF OLD.profile_version IS NULL THEN RETURN NEW; END IF;
    SELECT x.* INTO STRICT previous FROM tokko_operator.remote_profiles r
    CROSS JOIN LATERAL jsonb_populate_record(NULL::public.contacts,r.body) x
    WHERE r.version=OLD.profile_version AND r.contact_id=OLD.id AND r.page_id=OLD.page_id AND r.psid=OLD.psid;
    NEW.profile_pic:=coalesce(NEW.profile_pic,previous.profile_pic);
    NEW.best_contact_hours:=coalesce(NEW.best_contact_hours,previous.best_contact_hours);
    NEW.best_contact_confidence:=coalesce(NEW.best_contact_confidence,previous.best_contact_confidence);
    NEW.interaction_count:=coalesce(NEW.interaction_count,previous.interaction_count);
    NEW.profile_version:=NULL;
    INSERT INTO tokko_operator.profile_retired(version) VALUES(OLD.profile_version);
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION tokko_operator.profile_edit() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER zzz_contact_profile_edit BEFORE INSERT OR UPDATE OR DELETE ON public.contacts
    FOR EACH ROW EXECUTE FUNCTION tokko_operator.profile_edit();

-- Batch reader called only after Page access checks. Never resolve caller-
-- supplied store hints or retired versions. Limit remote results by version.
CREATE FUNCTION public.tokko_contact_profiles(p_page uuid,p_ids uuid[])
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE versions uuid[]; result jsonb;
BEGIN
    IF p_page IS NULL OR coalesce(cardinality(p_ids),0) NOT BETWEEN 1 AND 100
        THEN RAISE EXCEPTION 'Invalid contact read'; END IF;
    SELECT array_agg(profile_version) INTO versions FROM public.contacts
        WHERE page_id=p_page AND id=ANY(p_ids) AND profile_version IS NOT NULL;
    IF versions IS NULL THEN RETURN '[]'; END IF;
    WITH remote AS MATERIALIZED (
        SELECT * FROM tokko_operator.remote_profiles WHERE version=ANY(versions) AND page_id=p_page
    )
    SELECT coalesce(jsonb_agg(jsonb_build_object('version',r.version,'body',r.body)),'[]')
        INTO result FROM remote r JOIN public.contacts c ON c.profile_version=r.version
        AND c.id=r.contact_id AND c.page_id=r.page_id AND c.psid=r.psid
        WHERE c.id=ANY(p_ids) AND c.page_id=p_page;
    RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.tokko_contact_profiles(uuid,uuid[]) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tokko_contact_profiles(uuid,uuid[]) TO service_role;

CREATE FUNCTION tokko_operator.move_profiles(batch_size int DEFAULT 250)
RETURNS int LANGUAGE plpgsql SET search_path=pg_catalog SET lock_timeout='750ms' AS $$
DECLARE ctl tokko_operator.profile_control; candidates jsonb; refs uuid[]; actual int; next_id uuid; expired uuid[];
BEGIN
    IF batch_size IS NULL OR batch_size NOT BETWEEN 1 AND 500 THEN RAISE EXCEPTION 'Invalid batch'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended('tokko.shards.auto',0)) THEN RETURN 0; END IF;
    SELECT * INTO STRICT ctl FROM tokko_operator.profile_control FOR UPDATE;
    IF ctl.mode='off' OR NOT ctl.readers_verified OR ctl.next_scan>now() THEN RETURN 0; END IF;
    IF NOT EXISTS(SELECT FROM app_private.shard_progress WHERE mode='directory' AND indexing)
       OR NOT EXISTS(SELECT FROM tokko_operator.state s JOIN app_private.shard_registry r
          ON r.project=s.project AND r.node='db2' WHERE s.failures=0 AND s.last_ok>now()-interval '13 hours'
          AND (ctl.mode='restore' OR s.store_bytes<400000000))
    THEN RAISE EXCEPTION 'Check DB2 health and layout'; END IF;
    IF pg_database_size(current_database())>=460000000 THEN RAISE EXCEPTION 'Primary space hold'; END IF;
    IF ctl.mode='split' AND NOT ctl.activated THEN
        IF pg_database_size(current_database())<350000000 THEN RETURN 0; END IF;
        UPDATE tokko_operator.profile_control SET activated=true;
    END IF;
    SELECT array_agg(version) INTO expired FROM (SELECT version FROM tokko_operator.profile_retired
        WHERE eligible_at<=now() ORDER BY eligible_at LIMIT 500) r;
    IF expired IS NOT NULL THEN
        IF EXISTS(SELECT FROM public.contacts WHERE profile_version=ANY(expired)) THEN
            RAISE EXCEPTION 'Cannot collect live profiles'; END IF;
        DELETE FROM tokko_operator.remote_profiles WHERE version=ANY(expired);
        DELETE FROM tokko_operator.profile_retired WHERE version=ANY(expired);
    END IF;
    PERFORM set_config('tokko.profile_job','on',true),set_config('tokko.shard_move','on',true);
    IF ctl.mode='split' THEN
        -- UUIDs are stable across imports. Never create a second ID to move a contact.
        SELECT jsonb_agg(jsonb_build_object('version',v,'body',body)),array_agg(v),
            (array_agg(id ORDER BY id DESC))[1] INTO candidates,refs,next_id
        FROM (SELECT c.id,gen_random_uuid() v,to_jsonb(c)-'profile_version' AS body FROM public.contacts c
            WHERE c.id<'80000000-0000-0000-0000-000000000000'::uuid
              AND (ctl.cursor_id IS NULL OR c.id>ctl.cursor_id) AND c.profile_version IS NULL
              AND c.page_id IS NOT NULL AND c.psid<>'' AND jsonb_typeof(c.best_contact_hours) IS DISTINCT FROM 'string'
            ORDER BY c.id LIMIT batch_size) batch;
        IF candidates IS NOT NULL THEN
            INSERT INTO tokko_operator.remote_profiles(version,contact_id,page_id,psid,body)
            SELECT version,(body->>'id')::uuid,(body->>'page_id')::uuid,body->>'psid',body
              FROM jsonb_to_recordset(candidates) b(version uuid,body jsonb);
            IF (SELECT count(*) FROM tokko_operator.remote_profiles r
                JOIN jsonb_to_recordset(candidates) b(version uuid,body jsonb) USING(version)
                WHERE r.version=ANY(refs) AND r.body=b.body AND r.contact_id=(b.body->>'id')::uuid
                    AND r.page_id=(b.body->>'page_id')::uuid AND r.psid=b.body->>'psid')<>cardinality(refs)
            THEN RAISE EXCEPTION 'Full profile read-back failed'; END IF;
            UPDATE public.contacts c SET profile_version=b.version,profile_pic=NULL,best_contact_hours=NULL,
                best_contact_confidence=NULL,interaction_count=NULL
            FROM jsonb_to_recordset(candidates) b(version uuid,body jsonb)
            WHERE c.id=(b.body->>'id')::uuid AND c.profile_version IS NULL AND to_jsonb(c)-'profile_version'=b.body;
            GET DIAGNOSTICS actual=ROW_COUNT;
            IF actual<>cardinality(refs) THEN RAISE EXCEPTION 'Contact changed during split' USING ERRCODE='40001'; END IF;
        END IF;
    ELSE
        SELECT array_agg(profile_version),(array_agg(id ORDER BY id DESC))[1] INTO refs,next_id
        FROM (SELECT id,profile_version FROM public.contacts WHERE profile_version IS NOT NULL
            AND (ctl.cursor_id IS NULL OR id>ctl.cursor_id) ORDER BY id LIMIT batch_size) batch;
        IF refs IS NOT NULL THEN
            WITH remote AS MATERIALIZED (SELECT * FROM tokko_operator.remote_profiles WHERE version=ANY(refs))
            UPDATE public.contacts c SET profile_version=NULL,profile_pic=x.profile_pic,
                best_contact_hours=x.best_contact_hours,best_contact_confidence=x.best_contact_confidence,
                interaction_count=x.interaction_count
            FROM remote r CROSS JOIN LATERAL jsonb_populate_record(NULL::public.contacts,r.body) x
            WHERE c.id=r.contact_id AND c.page_id=r.page_id AND c.psid=r.psid AND c.profile_version=r.version;
            GET DIAGNOSTICS actual=ROW_COUNT;
            IF actual<>cardinality(refs) THEN RAISE EXCEPTION 'Full profile restore failed'; END IF;
        END IF;
    END IF;
    actual:=coalesce(actual,0);
    UPDATE tokko_operator.profile_control SET cursor_id=next_id,last_run=now(),
        moved=moved+CASE WHEN mode='split' THEN actual ELSE 0 END,
        restored=restored+CASE WHEN mode='restore' THEN actual ELSE 0 END,
        next_scan=CASE WHEN actual=0 THEN now()+interval '15 minutes' ELSE now() END;
    PERFORM set_config('tokko.profile_job','off',true),set_config('tokko.shard_move','off',true);
    RETURN actual;
END $$;
REVOKE ALL ON FUNCTION tokko_operator.move_profiles(int) FROM PUBLIC,anon,authenticated,service_role;
INSERT INTO app_private.schema_migrations(version,description)
VALUES('20261228_004','Full contact ownership and verified profile reads. Disabled until reader cutover.');
