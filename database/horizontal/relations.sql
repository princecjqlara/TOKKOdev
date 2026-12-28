-- Owner-local relations. Global Page, tag, actor and campaign IDs are checked by the coordinator.
CREATE TABLE horizontal.contacts (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    page_id uuid NOT NULL,
    psid text NOT NULL,
    name text,
    profile_pic text,
    last_interaction_at timestamptz,
    created_at timestamptz DEFAULT now(),
    updated_at timestamptz DEFAULT now(),
    first_interaction_at timestamptz,
    best_contact_hours jsonb DEFAULT '[]'::jsonb,
    interaction_count integer DEFAULT 0,
    best_contact_hour integer,
    best_contact_confidence text DEFAULT 'none'::text,
    last_inbound_at timestamptz,
    tokko_inquiry_origin_mid text,
    bucket integer NOT NULL REFERENCES horizontal.buckets(bucket),
    CHECK (bucket=horizontal.bucket_for(page_id,psid) AND psid<>''),
    UNIQUE (id,page_id),
    CHECK (((name IS NULL) OR ((btrim(name) <> ''::text) AND (lower(btrim(name)) <> ALL (ARRAY['unknown'::text, 'unknown name'::text, 'unknown user'::text, 'facebook user'::text, 'messenger contact'::text, 'undefined'::text, 'null'::text]))))),
    PRIMARY KEY (id),
    UNIQUE (page_id, psid)
);

CREATE TABLE horizontal.contact_tags (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    contact_id uuid NOT NULL,
    tag_id uuid,
    created_at timestamptz DEFAULT now(),
    created_by uuid,
    FOREIGN KEY (contact_id) REFERENCES horizontal.contacts(id) ON DELETE RESTRICT,
    PRIMARY KEY (id),
    UNIQUE (contact_id, tag_id)
);

CREATE TABLE horizontal.workflow_automation_states (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    automation_id uuid NOT NULL,
    contact_id uuid NOT NULL,
    status text NOT NULL DEFAULT 'active'::text,
    current_step_index integer NOT NULL DEFAULT 0,
    next_step_at timestamptz,
    stopped_at timestamptz,
    stopped_reason text,
    last_triggered_at timestamptz,
    last_sent_at timestamptz,
    last_contact_reply_at timestamptz,
    completed_at timestamptz,
    created_at timestamptz DEFAULT now(),
    updated_at timestamptz DEFAULT now(),
    FOREIGN KEY (contact_id) REFERENCES horizontal.contacts(id) ON DELETE RESTRICT,
    CHECK ((status = ANY (ARRAY['active'::text, 'stopped'::text, 'completed'::text]))),
    PRIMARY KEY (id),
    UNIQUE (automation_id, contact_id)
);

CREATE TABLE horizontal.outbound_message_events (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    page_id uuid NOT NULL,
    contact_id uuid NOT NULL,
    message_id text NOT NULL,
    source_type text NOT NULL,
    source_id uuid,
    source_name text,
    actor_user_id uuid,
    actor_name text,
    message_kind text,
    sent_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (contact_id,page_id) REFERENCES horizontal.contacts(id,page_id) ON DELETE RESTRICT,
    CHECK ((source_type = ANY (ARRAY['manual'::text, 'campaign'::text, 'automation'::text, 'welcome'::text]))),
    PRIMARY KEY (id),
    UNIQUE (message_id)
);

CREATE TABLE horizontal.tokko_inquiry_events (
    id bigint NOT NULL,
    page_id uuid NOT NULL,
    contact_id uuid NOT NULL,
    message_digest bytea NOT NULL,
    kind text NOT NULL,
    source text NOT NULL,
    stage text,
    occurred_at timestamptz NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    time_basis text NOT NULL,
    actor_user_id uuid,
    new_contact boolean NOT NULL DEFAULT false,
    returning_after_days integer NOT NULL,
    FOREIGN KEY (contact_id,page_id) REFERENCES horizontal.contacts(id,page_id) ON DELETE RESTRICT,
    CHECK (((kind = 'stage'::text) = (stage IS NOT NULL))),
    CHECK ((kind = ANY (ARRAY['inbound'::text, 'outbound'::text, 'stage'::text]))),
    CHECK ((octet_length(message_digest) = 32)),
    CHECK (((returning_after_days >= 1) AND (returning_after_days <= 365))),
    CHECK ((source = ANY (ARRAY['messenger'::text, 'manual'::text, 'campaign'::text, 'automation'::text, 'welcome'::text]))),
    CHECK ((stage = ANY (ARRAY['qualified'::text, 'converted'::text, 'unqualified'::text, 'lost'::text, 'order_created'::text]))),
    CHECK ((time_basis = ANY (ARRAY['provider'::text, 'accepted_send'::text]))),
    PRIMARY KEY (id),
    UNIQUE (page_id, message_digest)
);

CREATE TABLE horizontal.campaign_recipients (
    campaign_id uuid NOT NULL,
    contact_id uuid NOT NULL,
    status text DEFAULT 'pending'::text,
    sent_at timestamptz,
    error_message text,
    scheduled_at timestamptz,
    next_scheduled_at timestamptz,
    claim_token uuid,
    claimed_at timestamptz,
    created_at timestamptz DEFAULT now(),
    message_sent_count integer DEFAULT 0,
    last_contacted_at timestamptz,
    message_id text,
    FOREIGN KEY (contact_id) REFERENCES horizontal.contacts(id) ON DELETE RESTRICT,
    CHECK (((message_id IS NULL) OR ((char_length(message_id) >= 1) AND (char_length(message_id) <= 500)))),
    CHECK ((status = ANY (ARRAY['pending'::text, 'processing'::text, 'sent'::text, 'failed'::text]))),
    PRIMARY KEY (campaign_id, contact_id)
);

CREATE TABLE horizontal.contact_interaction_hourly_stats (
    contact_id uuid NOT NULL,
    page_id uuid NOT NULL,
    hour_of_day smallint NOT NULL,
    is_from_contact boolean NOT NULL DEFAULT true,
    interaction_count integer NOT NULL DEFAULT 1,
    first_interaction_at timestamptz NOT NULL,
    last_interaction_at timestamptz NOT NULL,
    FOREIGN KEY (contact_id,page_id) REFERENCES horizontal.contacts(id,page_id) ON DELETE RESTRICT,
    CHECK ((last_interaction_at >= first_interaction_at)),
    CHECK (((hour_of_day >= 0) AND (hour_of_day <= 23))),
    CHECK ((interaction_count > 0)),
    PRIMARY KEY (contact_id, page_id, hour_of_day, is_from_contact)
);

CREATE TABLE horizontal.campaign_delivery_failures (
    campaign_id uuid NOT NULL,
    contact_id uuid NOT NULL,
    error_message text NOT NULL,
    failed_at timestamptz NOT NULL DEFAULT now(),
    attempt_count smallint NOT NULL DEFAULT 1,
    diagnostic jsonb,
    FOREIGN KEY (contact_id) REFERENCES horizontal.contacts(id) ON DELETE RESTRICT,
    CHECK ((attempt_count > 0)),
    PRIMARY KEY (campaign_id, contact_id)
);
