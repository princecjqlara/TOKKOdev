-- Coordinator contains placement metadata, never per-contact locators.
CREATE TABLE horizontal.owners (
    bucket integer PRIMARY KEY CHECK(bucket BETWEEN 0 AND 4095),
    node text NOT NULL CHECK(node ~ '^[a-z][a-z0-9_]{0,11}$'),
    epoch bigint NOT NULL CHECK(epoch>0),
    destination text CHECK(destination ~ '^[a-z][a-z0-9_]{0,11}$' AND destination<>node),
    state text NOT NULL CHECK(state IN ('ready','moving','verified','published')),
    digest text,
    CHECK ((state='ready')=(destination IS NULL))
);

-- Only aggregate counters and opaque claim tokens cross the store boundary.
CREATE TABLE horizontal.delivery_totals (
    campaign_id uuid PRIMARY KEY,
    page_id uuid NOT NULL,
    sent bigint NOT NULL DEFAULT 0,
    failed bigint NOT NULL DEFAULT 0
);
CREATE TABLE horizontal.counted_claims (
    claim_token uuid PRIMARY KEY,
    campaign_id uuid NOT NULL REFERENCES horizontal.delivery_totals(campaign_id),
    outcome text NOT NULL CHECK(outcome IN ('sent','failed','retry'))
);
CREATE FUNCTION horizontal.apply_receipt(p_token uuid,p_campaign uuid,p_page uuid,p_outcome text)
RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
    PERFORM 1 FROM horizontal.delivery_totals WHERE campaign_id=p_campaign AND page_id=p_page FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Unknown campaign or Page'; END IF;
    INSERT INTO horizontal.counted_claims VALUES(p_token,p_campaign,p_outcome) ON CONFLICT DO NOTHING;
    IF FOUND THEN
        UPDATE horizontal.delivery_totals SET sent=sent+(p_outcome='sent')::int,
            failed=failed+(p_outcome='failed')::int WHERE campaign_id=p_campaign;
    ELSIF NOT EXISTS(SELECT 1 FROM horizontal.counted_claims WHERE claim_token=p_token
                    AND campaign_id=p_campaign AND outcome=p_outcome) THEN
        RAISE EXCEPTION 'Conflicting delivery receipt';
    END IF;
    RETURN true;
END $$;
REVOKE ALL ON FUNCTION horizontal.apply_receipt(uuid,uuid,uuid,text) FROM PUBLIC;
