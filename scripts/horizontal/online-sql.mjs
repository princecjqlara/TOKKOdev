import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const sql=name=>readFileSync(new URL('../../database/horizontal/online-'+name+'.sql',import.meta.url),'utf8').replaceAll('\r','');

// Emit only. This module has no connection or environment loader.
export function onlineSql(node){
    if(!['primary','db2'].includes(node))throw Error('Expected db2 or primary');
    const primary=node==='primary';
    const [inventory,grant,planner]=sql('plan').split(/-- (?:DB2|COORDINATOR) ONLY/);
    const [peerClaims,claims]=sql('claims').split('-- COORDINATOR ONLY');
    const [sample,sampleGrant,metrics]=sql('metrics').split(/-- (?:DB2|COORDINATOR) ONLY/);
    if(!sampleGrant||!metrics||!planner||!claims)throw Error('Missing installation boundary');
    const guard=primary?`NOT horizontal.assert_layout()
        OR NOT EXISTS(SELECT FROM pg_foreign_server WHERE srvname='tokko_horizontal_store'
            AND srvoptions @> ARRAY['host=db.loqtapnuzakkpadpdpqn.supabase.co','sslmode=verify-full'])
        OR EXISTS(SELECT FROM cron.job WHERE active AND jobname='tokko-horizontal-balance')`
        :`NOT EXISTS(SELECT FROM tokko_store.identity WHERE node='db2' AND project='loqtapnuzakkpadpdpqn')
        OR (SELECT max(version) FROM horizontal.schema_migrations) IS DISTINCT FROM '20261229_002'`;
    return [`
        SET LOCAL lock_timeout='1s';
        DO $$ BEGIN
            IF (SELECT max(version) FROM horizontal.routing_migrations) IS DISTINCT FROM '20261229_${primary?'009':'005'}'
                OR to_regclass('horizontal.balance_window') IS NOT NULL
                OR ${guard}
            THEN RAISE EXCEPTION 'Unexpected online transfer baseline'; END IF;
        END $$;`,sql('owner'),inventory,primary?planner:grant,
        ...(primary?[sql('read'),sql('pins'),claims,sample,metrics,sql('transfer'),sql('job')]:[sql('peer'),peerClaims,sample,sampleGrant]),
        `INSERT INTO horizontal.routing_migrations(version) VALUES('20261229_${primary?'010':'006'}');`
    ].join('\n');
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
    process.stdout.write('BEGIN;\n'+onlineSql(process.argv[2])+'\nROLLBACK;\n');
}
