-- Apply on each owner. Only expose child rows when their parent is active.
DO $$
DECLARE t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['contact_tags','workflow_automation_states','campaign_recipients',
        'campaign_delivery_failures','contact_interaction_hourly_stats','tokko_inquiry_events','outbound_message_events']
    LOOP
        EXECUTE format('CREATE VIEW horizontal.%I AS SELECT r.* FROM horizontal.%I r
            JOIN horizontal.live_contacts c ON c.id=r.contact_id','live_'||t,t);
        EXECUTE format('REVOKE ALL ON horizontal.%I FROM PUBLIC,anon,authenticated,service_role','live_'||t);
    END LOOP;
END $$;
