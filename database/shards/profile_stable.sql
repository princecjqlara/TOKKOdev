-- Primary after profile_unique.sql on DB2, the overlay reader, and
-- profile_update_link.sql in this transaction. Keep the same job and leases.
DO $$
BEGIN
    IF (SELECT max(version) FROM app_private.schema_migrations) IS DISTINCT FROM '20261228_004'
       OR NOT pg_try_advisory_xact_lock(hashtextextended('tokko.shards.auto',0))
       OR NOT EXISTS(SELECT FROM pg_constraint WHERE conrelid='public.contacts'::regclass
           AND contype='u' AND pg_get_constraintdef(oid)='UNIQUE (page_id, psid)')
       OR to_regclass('tokko_operator.remote_updates') IS NULL
    THEN RAISE EXCEPTION 'Verify contact identity, scheduler and profile migration'; END IF;
END $$;
ALTER TABLE public.contacts ADD COLUMN profile_pending boolean NOT NULL DEFAULT false;
ALTER TABLE public.contacts DROP CONSTRAINT contact_profile_owner;
ALTER TABLE public.contacts ADD CONSTRAINT contact_profile_owner CHECK (
    (profile_version IS NULL AND NOT profile_pending) OR
    (profile_version IS NOT NULL AND page_id IS NOT NULL AND
        (profile_pending OR (profile_pic IS NULL AND best_contact_hours IS NULL
            AND best_contact_confidence IS NULL AND interaction_count IS NULL)))
) NOT VALID;

-- A resync of an existing (page_id, psid) keeps its id and owner.
-- Non-null detail fields are unflushed edits. Primary filters and readers
-- see changes immediately, even if the DB2 connection is temporarily down.
CREATE OR REPLACE FUNCTION tokko_operator.profile_edit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE worker boolean := session_user='postgres'
    AND current_setting('tokko.profile_job',true) IS NOT DISTINCT FROM 'on'
    AND current_setting('tokko.shard_move',true) IS NOT DISTINCT FROM 'on';
BEGIN
    IF TG_OP='INSERT' THEN
        IF NEW.profile_version IS NOT NULL OR NEW.profile_pending THEN RAISE EXCEPTION 'Managed profile'; END IF;
        RETURN NEW;
    END IF;
    IF TG_OP='DELETE' THEN
        IF OLD.profile_version IS NOT NULL THEN
            INSERT INTO tokko_operator.profile_retired(version,eligible_at) VALUES(OLD.profile_version,now());
        END IF;
        RETURN OLD;
    END IF;
    IF (OLD.id,OLD.page_id,OLD.psid) IS DISTINCT FROM (NEW.id,NEW.page_id,NEW.psid)
       AND (OLD.profile_version IS NOT NULL OR NEW.profile_version IS NOT NULL)
    THEN RAISE EXCEPTION 'Cannot change remote contact identity'; END IF;
    IF worker THEN
        IF OLD.profile_version IS NOT NULL AND NEW.profile_version IS NULL THEN
            INSERT INTO tokko_operator.profile_retired(version,eligible_at) VALUES(OLD.profile_version,now());
        END IF;
        NEW.updated_at:=OLD.updated_at;
        RETURN NEW;
    END IF;
    IF NEW.profile_version IS DISTINCT FROM OLD.profile_version
       OR NEW.profile_pending IS DISTINCT FROM OLD.profile_pending
    THEN RAISE EXCEPTION 'Managed profile locator'; END IF;
    IF OLD.profile_version IS NULL THEN RETURN NEW; END IF;
    NEW.profile_pic:=coalesce(NEW.profile_pic,OLD.profile_pic);
    NEW.best_contact_hours:=coalesce(NEW.best_contact_hours,OLD.best_contact_hours);
    NEW.best_contact_confidence:=coalesce(NEW.best_contact_confidence,OLD.best_contact_confidence);
    NEW.interaction_count:=coalesce(NEW.interaction_count,OLD.interaction_count);
    NEW.profile_pending:=true;
    RETURN NEW;
END $$;

-- Strip internal routing metadata and omit only untouched detail fields.
-- A null audience value (e.g. a cleared name) still propagates.
CREATE FUNCTION tokko_operator.profile_patch(c public.contacts) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
    SELECT (to_jsonb(c)-'profile_version'-'profile_pending') -
        ARRAY(SELECT k FROM unnest(ARRAY['profile_pic','best_contact_hours',
            'best_contact_confidence','interaction_count']) k WHERE to_jsonb(c)->k='null'::jsonb)
$$;
REVOKE ALL ON FUNCTION tokko_operator.profile_patch(public.contacts) FROM PUBLIC,anon,authenticated,service_role;

-- Check the response before acknowledging a patch. A concurrent edit stays
-- pending if its source snapshot changed while the FDW request was running.
CREATE FUNCTION tokko_operator.flush_profile_updates() RETURNS int
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE edits jsonb; refs uuid[]; n int;
BEGIN
    SELECT jsonb_agg(jsonb_build_object('version',version,'patch',patch)),array_agg(version)
        INTO edits,refs FROM (
            SELECT c.profile_version AS version,tokko_operator.profile_patch(c) AS patch
            FROM public.contacts c WHERE profile_pending ORDER BY updated_at,id LIMIT 500
        ) b;
    IF edits IS NULL THEN RETURN 0; END IF;
    INSERT INTO tokko_operator.remote_updates(payload) VALUES(edits);
    IF (SELECT count(*) FROM tokko_operator.remote_profiles r
        JOIN jsonb_to_recordset(edits) b(version uuid,patch jsonb) USING(version)
        WHERE r.version=ANY(refs)
          AND NOT EXISTS(SELECT FROM jsonb_each(b.patch) kv WHERE r.body->kv.key IS DISTINCT FROM kv.value)
        )<>cardinality(refs)
    THEN RAISE EXCEPTION 'Profile update read-back failed'; END IF;
    UPDATE public.contacts c SET profile_pending=false,profile_pic=NULL,best_contact_hours=NULL,
        best_contact_confidence=NULL,interaction_count=NULL
    FROM jsonb_to_recordset(edits) b(version uuid,patch jsonb)
    WHERE c.id=(b.patch->>'id')::uuid AND c.profile_pending AND c.profile_version=b.version
        AND tokko_operator.profile_patch(c)=b.patch;
    GET DIAGNOSTICS n=ROW_COUNT;
    RETURN n;
END $$;
REVOKE ALL ON FUNCTION tokko_operator.flush_profile_updates() FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION tokko_operator.move_profiles(batch_size int DEFAULT 250)
RETURNS int LANGUAGE plpgsql SET search_path=pg_catalog SET lock_timeout='750ms' AS $$
DECLARE ctl tokko_operator.profile_control; candidates jsonb; refs uuid[]; actual int; next_id uuid; expired uuid[];
    eligible int; owned int; to_move int; to_restore int;
BEGIN
    IF batch_size IS NULL OR batch_size NOT BETWEEN 1 AND 500 THEN RAISE EXCEPTION 'Invalid batch'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended('tokko.shards.auto',0)) THEN RETURN 0; END IF;
    SELECT * INTO STRICT ctl FROM tokko_operator.profile_control FOR UPDATE;
    IF ctl.mode='off' OR NOT ctl.readers_verified OR (ctl.next_scan>now() AND NOT EXISTS(SELECT FROM public.contacts WHERE profile_pending)) THEN RETURN 0; END IF;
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
    PERFORM tokko_operator.flush_profile_updates();
    IF ctl.next_scan>now() THEN
        PERFORM set_config('tokko.profile_job','off',true),set_config('tokko.shard_move','off',true);
        RETURN 0;
    END IF;
    -- Count owners, not UUID ranges. UUID order only breaks ties.
    SELECT count(*),count(profile_version) INTO eligible,owned FROM public.contacts
        WHERE page_id IS NOT NULL AND psid<>'' AND jsonb_typeof(best_contact_hours) IS DISTINCT FROM 'string';
    to_move:=CASE WHEN ctl.mode='split' THEN least(batch_size,eligible/2-owned) ELSE 0 END;
    to_restore:=CASE WHEN ctl.mode='restore' THEN batch_size ELSE least(batch_size,owned-(eligible+1)/2) END;
    IF to_move>0 THEN
        SELECT jsonb_agg(jsonb_build_object('version',v,'body',body)),array_agg(v),
            (array_agg(id ORDER BY id DESC))[1] INTO candidates,refs,next_id
        FROM (SELECT c.id,gen_random_uuid() v,to_jsonb(c)-'profile_version'-'profile_pending' AS body
            FROM public.contacts c
            WHERE c.profile_version IS NULL AND c.page_id IS NOT NULL AND c.psid<>''
              AND jsonb_typeof(c.best_contact_hours) IS DISTINCT FROM 'string'
            ORDER BY c.id LIMIT to_move) batch;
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
            WHERE c.id=(b.body->>'id')::uuid AND c.profile_version IS NULL AND to_jsonb(c)-'profile_version'-'profile_pending'=b.body;
            GET DIAGNOSTICS actual=ROW_COUNT;
            IF actual<>cardinality(refs) THEN RAISE EXCEPTION 'Contact changed during split' USING ERRCODE='40001'; END IF;
        END IF;
    ELSIF to_restore>0 THEN
        SELECT array_agg(profile_version),(array_agg(id ORDER BY id DESC))[1] INTO refs,next_id
        FROM (SELECT id,profile_version FROM public.contacts WHERE profile_version IS NOT NULL AND NOT profile_pending
            ORDER BY id DESC LIMIT to_restore) batch;
        IF refs IS NOT NULL THEN
            WITH remote AS MATERIALIZED (SELECT * FROM tokko_operator.remote_profiles WHERE version=ANY(refs))
            UPDATE public.contacts c SET profile_version=NULL,profile_pic=x.profile_pic,
                best_contact_hours=x.best_contact_hours,best_contact_confidence=x.best_contact_confidence,
                interaction_count=x.interaction_count
            FROM remote r CROSS JOIN LATERAL jsonb_populate_record(NULL::public.contacts,r.body) x
            WHERE c.id=r.contact_id AND c.page_id=r.page_id AND c.psid=r.psid AND c.profile_version=r.version AND NOT c.profile_pending;
            GET DIAGNOSTICS actual=ROW_COUNT;
            IF actual<>cardinality(refs) THEN RAISE EXCEPTION 'Full profile restore failed'; END IF;
        END IF;
    END IF;
    actual:=coalesce(actual,0);
    UPDATE tokko_operator.profile_control SET cursor_id=next_id,last_run=now(),
        moved=moved+CASE WHEN to_move>0 THEN actual ELSE 0 END,
        restored=restored+CASE WHEN to_restore>0 THEN actual ELSE 0 END,
        next_scan=CASE WHEN actual=0 THEN now()+interval '15 minutes' ELSE now() END;
    PERFORM set_config('tokko.profile_job','off',true),set_config('tokko.shard_move','off',true);
    RETURN actual;
END $$;
REVOKE ALL ON FUNCTION tokko_operator.move_profiles(int) FROM PUBLIC,anon,authenticated,service_role;

INSERT INTO app_private.schema_migrations(version,description)
VALUES('20261228_005','Stable profile ownership, coalesced resync edits and balanced placement.');
