// Only the inactive DB2 that has already installed 001 can use this step.
// The caller owns the transaction and decides whether to commit a verified run.
import { readFileSync } from 'node:fs';
const sql=name=>readFileSync(new URL('../../database/horizontal/'+name+'.sql',import.meta.url),'utf8');
const ownerOnly=name=>{
    const parts=sql(name).split('-- COORDINATOR ONLY');
    if(parts.length!==2)throw Error('Missing owner boundary');
    return parts[0];
};
export function ownerCommands(){
    return [sql('visible'),sql('write-owner'),sql('recipient-owner'),sql('insights'),
        ownerOnly('claims'),ownerOnly('mutations')].join('\n');
}
// The previous function must come from the protected pre-upgrade catalog
// snapshot. Only permit reversal while the owner is unused and unlinked.
export function reverseInactiveOwner(previousUpsert){
    if(!previousUpsert.startsWith('CREATE OR REPLACE FUNCTION horizontal.upsert_contacts('))
        throw Error('Invalid owner function backup');
    return `
        SET LOCAL lock_timeout='1s';
        LOCK TABLE horizontal.schema_migrations,horizontal.buckets IN ACCESS EXCLUSIVE MODE NOWAIT;
        DO $guard$
        BEGIN
            IF (SELECT array_agg(version ORDER BY version) FROM horizontal.schema_migrations)
                    IS DISTINCT FROM ARRAY['20261229_001','20261229_002']
                OR NOT EXISTS(SELECT FROM tokko_store.identity WHERE node='db2' AND version=1
                    AND project='loqtapnuzakkpadpdpqn')
                OR EXISTS(SELECT FROM horizontal.buckets)
                OR EXISTS(SELECT FROM horizontal.contacts)
                OR EXISTS(SELECT FROM horizontal.campaign_gates)
                OR EXISTS(SELECT FROM horizontal.result_keys)
                OR EXISTS(SELECT FROM horizontal.claim_fences)
                OR EXISTS(SELECT FROM pg_roles WHERE rolname IN ('tokko_horizontal_link','tokko_horizontal_balance'))
            THEN RAISE EXCEPTION 'Cannot reverse a linked or populated owner'; END IF;
        END $guard$;
        DROP VIEW horizontal.write_batch,horizontal.recipient_batch,horizontal.claim_batch,
            horizontal.write_insight,horizontal.mutate,horizontal.live_contact_tags,
            horizontal.live_workflow_automation_states,horizontal.live_campaign_recipients,
            horizontal.live_campaign_delivery_failures,horizontal.live_contact_interaction_hourly_stats,
            horizontal.live_tokko_inquiry_events,horizontal.live_outbound_message_events RESTRICT;
        DROP FUNCTION horizontal.accept_batch(),horizontal.apply_contact_batch(uuid,jsonb,text),
            horizontal.apply_children(text,jsonb,boolean),horizontal.process_recipients(),
            horizontal.accept_insight(),horizontal.collect_events(uuid,uuid,timestamptz,jsonb),
            horizontal.accept_claim(),horizontal.apply_mutation() RESTRICT;
        DROP TABLE horizontal.result_keys,horizontal.claim_fences RESTRICT;
        ${previousUpsert};
        DELETE FROM horizontal.schema_migrations WHERE version='20261229_002';
    `;
}
export function upgradeInactiveOwner(){
    const body=sql('store').match(/CREATE FUNCTION horizontal\.upsert_contacts[\s\S]*?END \$\$;/g);
    if(body?.length!==1)throw Error('Unexpected upsert definition');
    return `
        SET LOCAL lock_timeout='1s';
        SET LOCAL statement_timeout='20s';
        LOCK TABLE horizontal.schema_migrations,horizontal.buckets IN ACCESS EXCLUSIVE MODE NOWAIT;
        DO $preflight$
        BEGIN
            IF (SELECT array_agg(version ORDER BY version) FROM horizontal.schema_migrations)
                    IS DISTINCT FROM ARRAY['20261229_001']
                OR (SELECT max(version) FROM tokko_store.schema_migrations) IS DISTINCT FROM '20261228_006'
                OR NOT EXISTS(SELECT FROM tokko_store.identity WHERE node='db2' AND version=1
                    AND project='loqtapnuzakkpadpdpqn')
                OR EXISTS(SELECT FROM horizontal.buckets)
                OR EXISTS(SELECT FROM horizontal.contacts)
                OR EXISTS(SELECT FROM horizontal.campaign_gates)
                OR to_regprocedure('horizontal.upsert_contacts(uuid,jsonb)') IS NULL
            THEN RAISE EXCEPTION 'Inactive owner baseline required'; END IF;
        END $preflight$;
        ${body[0].replace('CREATE FUNCTION','CREATE OR REPLACE FUNCTION')}
        ${ownerCommands()}
        REVOKE ALL ON ALL TABLES IN SCHEMA horizontal FROM PUBLIC,anon,authenticated,service_role;
        REVOKE ALL ON ALL FUNCTIONS IN SCHEMA horizontal FROM PUBLIC,anon,authenticated,service_role;
        DO $verify$
        BEGIN
            IF (SELECT count(*) FROM pg_class WHERE relnamespace='horizontal'::regnamespace AND relkind='v')<>13
                OR EXISTS(SELECT FROM unnest(ARRAY['anon','authenticated','service_role']) r
                    WHERE has_schema_privilege(r,'horizontal','USAGE'))
            THEN RAISE EXCEPTION 'Unexpected owner surface'; END IF;
        END $verify$;
        INSERT INTO horizontal.schema_migrations(version) VALUES('20261229_002');
    `;
}
