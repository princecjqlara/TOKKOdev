-- Roll back on the coordinator first. Refuse if the shared layout is in use.
DO $guard$
DECLARE name text;
BEGIN
    IF (SELECT max(version) FROM horizontal.routing_migrations) IS DISTINCT FROM '20261229_003'
       OR to_regclass('horizontal.contacts') IS NOT NULL
       OR (SELECT count(*) FROM horizontal.owners o JOIN horizontal.buckets b USING(bucket,epoch)
            WHERE o.node='primary' AND o.epoch=1 AND o.state='ready' AND b.active)<>4096
       OR EXISTS(SELECT FROM horizontal_peer.live_contacts)
    THEN RAISE EXCEPTION 'Link in use'; END IF;
    FOREACH name IN ARRAY ARRAY['write_batch','recipient_batch','claim_batch','write_insight','mutate'] LOOP
        EXECUTE format('ALTER FOREIGN TABLE horizontal_peer.%I OPTIONS (DROP updatable)',name);
    END LOOP;
END $guard$;
DELETE FROM horizontal.routing_migrations WHERE version='20261229_003';

-- DB2 ONLY
DO $guard$
BEGIN
    IF (SELECT max(version) FROM horizontal.routing_migrations) IS DISTINCT FROM '20261229_002'
      OR EXISTS(SELECT FROM horizontal.buckets)
      OR EXISTS(SELECT FROM horizontal.contacts)
      OR EXISTS(SELECT FROM horizontal.campaign_recipients)
      OR EXISTS(SELECT FROM horizontal.claim_fences)
      OR EXISTS(SELECT FROM horizontal.campaign_gates)
      OR EXISTS(SELECT FROM horizontal.queue_leases)
    THEN RAISE EXCEPTION 'Owner in use'; END IF;
END $guard$;
REVOKE INSERT ON horizontal.write_batch,horizontal.recipient_batch,horizontal.claim_batch,
    horizontal.write_insight,horizontal.mutate FROM tokko_horizontal_link;
ALTER ROLE tokko_horizontal_link SET default_transaction_read_only=on;
DELETE FROM horizontal.routing_migrations WHERE version='20261229_002';
