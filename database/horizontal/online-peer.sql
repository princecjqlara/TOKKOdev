-- DB2. One in-flight intent. Both possible commit outcomes keep a complete
-- copy on DB2. Only the coordinator can decide if it is authoritative.
CREATE TABLE horizontal.online_journal(
    singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
    ticket uuid, slot int, generation bigint, digest bytea,
    revision bigint NOT NULL DEFAULT 0
);
INSERT INTO horizontal.online_journal DEFAULT VALUES;
CREATE VIEW horizontal.online_status AS
    SELECT ticket,slot,generation,digest,revision,
        (SELECT md5(string_agg(bucket||':'||epoch,',' ORDER BY bucket))
         FROM horizontal.buckets WHERE active) AS layout
    FROM horizontal.online_journal;
CREATE VIEW horizontal.online_command AS
    SELECT NULL::uuid ticket,NULL::integer slot,NULL::bigint generation,NULL::text operation,
        NULL::jsonb body,NULL::bigint revision WHERE false;
CREATE FUNCTION horizontal.online_receive() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET lock_timeout='100ms' AS $$
DECLARE prior horizontal.online_journal;
BEGIN
    SELECT * INTO STRICT prior FROM horizontal.online_journal WHERE singleton FOR UPDATE NOWAIT;
    IF NEW.ticket IS NULL OR NEW.slot IS NULL OR NEW.generation IS NULL OR NEW.revision IS NOT NULL
    THEN RAISE EXCEPTION 'Invalid transfer command'; END IF;
    IF NEW.operation IN ('copy','snapshot') THEN
        IF prior.ticket IS NOT NULL THEN RAISE EXCEPTION 'Unresolved transfer'; END IF;
        IF NEW.operation='copy' THEN
            NEW.body:=horizontal.online_copy(NEW.slot,NEW.generation,NEW.body);
        ELSE
            NEW.body:=horizontal.online_snapshot(NEW.slot,NEW.generation);
        END IF;
        UPDATE horizontal.online_journal SET ticket=NEW.ticket,slot=NEW.slot,generation=NEW.generation,
            digest=sha256(convert_to(NEW.body::text,'UTF8')),revision=revision+1
            WHERE singleton RETURNING revision INTO NEW.revision;
    ELSIF NEW.operation IN ('keep','retire') THEN
        IF (NEW.ticket,NEW.slot,NEW.generation) IS DISTINCT FROM (prior.ticket,prior.slot,prior.generation)
            OR NEW.body IS NOT NULL THEN RAISE EXCEPTION 'Stale transfer command'; END IF;
        IF NEW.operation='retire' THEN
            PERFORM horizontal.online_retire(prior.slot,prior.generation,prior.digest);
        ELSE
            PERFORM FROM horizontal.buckets WHERE bucket=prior.slot AND active AND epoch=prior.generation;
            IF NOT FOUND THEN RAISE EXCEPTION 'Missing published bucket'; END IF;
        END IF;
        UPDATE horizontal.online_journal SET ticket=NULL,slot=NULL,generation=NULL,digest=NULL
            WHERE singleton RETURNING revision INTO NEW.revision;
    ELSE RAISE EXCEPTION 'Unknown transfer command'; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER online_command INSTEAD OF INSERT ON horizontal.online_command
    FOR EACH ROW EXECUTE FUNCTION horizontal.online_receive();
REVOKE ALL ON horizontal.online_journal,horizontal.online_status,horizontal.online_command
    FROM PUBLIC,anon,authenticated,service_role,tokko_horizontal_link;
REVOKE ALL ON FUNCTION horizontal.online_receive() FROM PUBLIC,anon,authenticated,service_role,tokko_horizontal_link;
GRANT SELECT ON horizontal.online_status TO tokko_horizontal_link;
GRANT SELECT,INSERT ON horizontal.online_command TO tokko_horizontal_link;

-- Carry the routing key on peer child views. No application-visible column
-- changes. Existing readers still use their original column lists.
DO $$
DECLARE rel text;
BEGIN
    FOREACH rel IN ARRAY horizontal.online_relations() LOOP
        IF rel='contacts' THEN CONTINUE; END IF;
        EXECUTE format('CREATE OR REPLACE VIEW horizontal.%I AS
            SELECT r.*,c.bucket AS owner_bucket FROM horizontal.%I r
            JOIN horizontal.live_contacts c ON c.id=r.contact_id','live_'||rel,rel);
    END LOOP;
END $$;
