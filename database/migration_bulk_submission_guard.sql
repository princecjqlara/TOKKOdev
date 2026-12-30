-- Coordinator only. Run inside a transaction, first with rollback.
SET LOCAL lock_timeout='750ms';
SET LOCAL statement_timeout='5s';
LOCK TABLE app_private.schema_migrations IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
    IF (SELECT max(version) FROM app_private.schema_migrations) IS DISTINCT FROM '20261228_005'
        OR (SELECT max(version) FROM horizontal.routing_migrations) IS DISTINCT FROM '20261229_013'
        OR to_regclass('app_private.bulk_submission_guards') IS NOT NULL
        OR EXISTS (SELECT FROM pg_proc WHERE pronamespace='public'::regnamespace
                   AND proname='tokko_reserve_bulk_submission')
    THEN RAISE EXCEPTION 'Review coordinator submission guard prerequisites'; END IF;
END $$;

-- No raw messages or audience IDs. One short-lived guard per canonical request.
CREATE TABLE app_private.bulk_submission_guards (
    fingerprint text PRIMARY KEY CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
    owner_token uuid NOT NULL,
    expires_at timestamptz NOT NULL
);
CREATE INDEX bulk_submission_expiry ON app_private.bulk_submission_guards(expires_at);
REVOKE ALL ON app_private.bulk_submission_guards FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.tokko_reserve_bulk_submission(p_fingerprint text,p_token uuid,p_release boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
    IF p_release IS NULL OR p_token IS NULL OR p_fingerprint IS NULL
       OR p_fingerprint !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'Invalid bulk reservation'; END IF;
    IF p_release THEN
        -- Only a confirmed no-write preview may surrender its own reservation.
        DELETE FROM app_private.bulk_submission_guards
        WHERE fingerprint=p_fingerprint AND owner_token=p_token;
        RETURN FOUND;
    END IF;
    DELETE FROM app_private.bulk_submission_guards WHERE fingerprint IN (
        SELECT fingerprint FROM app_private.bulk_submission_guards
        WHERE expires_at<=statement_timestamp() ORDER BY expires_at LIMIT 32 FOR UPDATE SKIP LOCKED
    );
    INSERT INTO app_private.bulk_submission_guards AS prior(fingerprint,owner_token,expires_at)
    VALUES(p_fingerprint,p_token,statement_timestamp()+interval '10 minutes')
    ON CONFLICT(fingerprint) DO UPDATE SET owner_token=excluded.owner_token,expires_at=excluded.expires_at
    WHERE prior.expires_at<=statement_timestamp();
    RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION public.tokko_reserve_bulk_submission(text,uuid,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.tokko_reserve_bulk_submission(text,uuid,boolean) TO service_role;
INSERT INTO app_private.schema_migrations(version,description)
VALUES('20261230_003','Serialize duplicate bulk creation requests across workers');
NOTIFY pgrst,'reload schema';
