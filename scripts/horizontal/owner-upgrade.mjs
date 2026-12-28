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
