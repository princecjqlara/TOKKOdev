-- Coordinator. The directory is a derived search index. The central authorization
-- and identity checks still apply to every row selected through this index.
ALTER TABLE app_private.shard_progress ADD COLUMN indexing boolean NOT NULL DEFAULT false;

CREATE FUNCTION app_private.shard_bucket(p_page uuid,p_psid text) RETURNS integer
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path=pg_catalog AS $$
    SELECT get_byte(decode(md5(p_page::text||':'||p_psid),'hex'),0)
$$;

CREATE TABLE app_private.shard_directory (
    page_id uuid REFERENCES public.pages ON DELETE CASCADE,
    bucket integer CHECK(bucket BETWEEN 0 AND 255),
    node text NOT NULL REFERENCES app_private.shard_registry(node),
    token text NOT NULL, total integer NOT NULL CHECK(total>=0),
    PRIMARY KEY(page_id,bucket)
);
CREATE TABLE app_private.shard_dirty (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    page_id uuid NOT NULL, bucket integer NOT NULL
);
CREATE INDEX shard_dirty_lookup ON app_private.shard_dirty(page_id,bucket);
REVOKE ALL ON app_private.shard_directory,app_private.shard_dirty FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION app_private.shard_invalidate() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog AS $$
BEGIN
    IF TG_OP='UPDATE' AND (OLD.id,OLD.page_id,OLD.psid,OLD.name,OLD.last_interaction_at)
        IS NOT DISTINCT FROM (NEW.id,NEW.page_id,NEW.psid,NEW.name,NEW.last_interaction_at)
        THEN RETURN NULL; END IF;
    -- Append instead of locking hot bucket rows inside webhook and import transactions.
    IF NOT (SELECT indexing FROM app_private.shard_progress) THEN RETURN NULL; END IF;
    IF TG_OP<>'INSERT' THEN
        INSERT INTO app_private.shard_dirty(page_id,bucket)
        SELECT OLD.page_id,app_private.shard_bucket(OLD.page_id,OLD.psid)
        FROM app_private.shard_split_pages WHERE page_id=OLD.page_id;
    END IF;
    IF TG_OP='INSERT' OR (TG_OP='UPDATE' AND (OLD.page_id,OLD.psid) IS DISTINCT FROM (NEW.page_id,NEW.psid)) THEN
        INSERT INTO app_private.shard_dirty(page_id,bucket)
        SELECT NEW.page_id,app_private.shard_bucket(NEW.page_id,NEW.psid)
        FROM app_private.shard_split_pages WHERE page_id=NEW.page_id;
    END IF;
    RETURN NULL;
END $$;

CREATE FUNCTION app_private.shard_drop_index_version() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog AS $$
BEGIN
    INSERT INTO app_private.shard_retired(node,token,eligible_at)
    VALUES(OLD.node,OLD.token,now()+interval '15 minutes') ON CONFLICT DO NOTHING;
    RETURN NULL;
END $$;
CREATE TRIGGER shard_directory_retire AFTER DELETE OR UPDATE ON app_private.shard_directory
    FOR EACH ROW EXECUTE FUNCTION app_private.shard_drop_index_version();
CREATE TRIGGER shard_dirty_contact AFTER INSERT OR DELETE OR UPDATE OF id,page_id,psid,name,last_interaction_at
    ON public.contacts FOR EACH ROW EXECUTE FUNCTION app_private.shard_invalidate();

CREATE FUNCTION public.tokko_shard_directory(p_page uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog AS $$
    SELECT CASE WHEN count(*)=256 THEN
        jsonb_agg(jsonb_build_object('bucket',bucket,'node',node,'token',token,'total',total) ORDER BY bucket)
        ELSE NULL END
    FROM app_private.shard_directory WHERE page_id=p_page
      AND (SELECT indexing FROM app_private.shard_progress)
      AND NOT EXISTS (SELECT FROM app_private.shard_dirty WHERE page_id=p_page)
$$;
REVOKE ALL ON FUNCTION app_private.shard_invalidate(),app_private.shard_drop_index_version(),
    app_private.shard_bucket(uuid,text),public.tokko_shard_directory(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tokko_shard_directory(uuid) TO service_role;
