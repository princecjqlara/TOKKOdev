// Default is read-only with an in-memory destination. --db2-rollback also
// stages the sample inside a transaction on an empty, unassigned DB2 owner.
// Neither path commits. Never display rows, database errors or keys.
import fs from 'node:fs';
import pg from 'pg';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {validateUsageAuditTarget} from '../audit-database-usage.mjs';
import {histogram,legacySnapshot} from './legacy.mjs';
import {placement} from './placement.mjs';
import {snapshot,stage,fingerprint,relations} from './move.mjs';
const require=createRequire(resolve('outputs/campaign-scale-tools/package.json'));
const {PGlite}=require('@electric-sql/pglite');
const env=process.env;
const clients=[];
let memory,phase='connection';
async function connect(project,connectionString) {
    const url=new URL(connectionString);
    if(url.search||url.hash||url.protocol!=='postgresql:'||url.port!=='5432'||url.pathname!=='/postgres'||
        url.username!=='postgres.'+project||!url.hostname.endsWith('.pooler.supabase.com')) throw Error();
    const ca=fs.readFileSync(env.TOKKO_SQL_CA_FILE||'.vercel/tokko-shard-prod-ca-2021.crt','utf8');
    const db=new pg.Client({connectionString,ssl:{ca,rejectUnauthorized:true},connectionTimeoutMillis:15000,query_timeout:60000});
    clients.push(db);
    db.on('error',()=>{});
    await db.connect();
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;SET LOCAL statement_timeout='45s';SET LOCAL lock_timeout='750ms';SET LOCAL TIME ZONE 'UTC'");
    return db;
}
try {
    const project='ucirfbweulbvjxmvtiox',second='loqtapnuzakkpadpdpqn';
    const {connectionString}=validateUsageAuditTarget({...env,DATABASE_POOLER_URL_6543:null},project);
    const primary=await connect(project,connectionString);
    const db2=await connect(second,env.TOKKO_DB2_DATABASE_POOLER_URL_5432);
    phase='ledger';
    const {rows:[store]}=await db2.query(`SELECT (SELECT max(version) FROM tokko_store.schema_migrations) ledger,
        pg_database_size(current_database()) AS bytes FROM tokko_store.identity WHERE node='db2' AND project=$1`,[second]);
    const {rows:[source]}=await primary.query(`SELECT (SELECT max(version) FROM app_private.schema_migrations) ledger,
        pg_database_size(current_database()) AS bytes, (SELECT count(*) FROM pg_constraint WHERE confrelid='public.contacts'::regclass) dependencies,
        (SELECT count(*) FROM public.contacts WHERE profile_version IS NOT NULL) AS remote,
        (SELECT count(*) FROM public.campaign_recipients WHERE claim_token IS NOT NULL OR claimed_at IS NOT NULL OR status='processing') AS claims
        FROM app_private.shard_registry WHERE node='db2' AND project=$1`,[second]);
    if(store?.ledger!=='20261228_006'||source?.ledger!=='20261228_005'||+source.dependencies!==7) throw Error();
    phase='sizing';
    const counts=await histogram(primary);
    const plan=placement(counts,['primary','db2']);
    const size=(await primary.query(`SELECT sum(pg_total_relation_size(oid))::bigint bytes
        FROM pg_class WHERE relnamespace IN ('public'::regnamespace,'app_private'::regnamespace)
        AND relname IN ('contacts','contact_tags','workflow_automation_states','outbound_message_events',
        'tokko_inquiry_events','campaign_recipients','contact_interaction_hourly_stats','campaign_delivery_failures')`)).rows[0];
    const remoteProbe=process.argv.includes('--db2-rollback');
    console.log({readOnly:!remoteProbe,source,store,plannedCounts:plan.totals,largestBucket:Math.max(...counts),
        currentRelationsBytes:+size.bytes,estimatedPrimaryWithHalfStaged:+source.bytes+Math.ceil(size.bytes/2),
        estimatedDB2WithHalfStaged:+store.bytes+Math.ceil(size.bytes/2)});
    phase='source snapshot';
    const selected=plan.records.filter(r=>r.node==='db2').sort((a,b)=>b.n-a.n)[0];
    const {data,counts:sample,rehydrated}=await legacySnapshot(primary,selected.bucket);
    for(const db of clients)await db.query('ROLLBACK');
    phase='isolated restore';
    memory=await PGlite.create();
    for(const file of ['bootstrap','relations','store','queue']) {
        await memory.exec(fs.readFileSync(new URL('../../database/horizontal/'+file+'.sql',import.meta.url),'utf8'));
    }
    await stage(memory,selected.bucket,1,data);
    phase='verify';
    if(fingerprint(await snapshot(memory,selected.bucket))!==fingerprint(data)) throw Error();
    console.log({sample,rehydrated,exactReadback:true});
    if(remoteProbe) {
        phase='DB2 isolated check';
        const empty=async()=> {
            const {rows:[check]}=await db2.query(`SELECT
                (SELECT max(version) FROM horizontal.schema_migrations) IN ('20261229_001','20261229_002') AND
                NOT EXISTS (SELECT FROM horizontal.buckets) AND
                NOT EXISTS (SELECT FROM horizontal.campaign_gates) AND
                NOT EXISTS (SELECT FROM horizontal.contacts) AS ok`);
            if(!check.ok) throw Error();
        };
        await db2.query("BEGIN; SET LOCAL TIME ZONE 'UTC'; SET LOCAL statement_timeout='10s'; SET LOCAL lock_timeout='500ms'");
        try {
            await db2.query("LOCK TABLE horizontal.buckets IN ACCESS EXCLUSIVE MODE NOWAIT");
            await empty();
            await db2.query("INSERT INTO horizontal.buckets(bucket,epoch,active) VALUES($1,1,false)",[selected.bucket]);
            for(const name of relations) {
                await db2.query(`INSERT INTO horizontal.${name}
                    SELECT * FROM jsonb_populate_recordset(NULL::horizontal.${name},$1::jsonb)`,[data[name]]);
            }
            if(fingerprint(await snapshot(db2,selected.bucket))!==fingerprint(data))throw Error();
            if((await db2.query('SELECT 1 FROM horizontal.live_contacts LIMIT 1')).rowCount)throw Error();
        } finally {
            await db2.query('ROLLBACK');
        }
        await empty();
        console.log({db2ExactReadback:true,visibleDuringStage:0,rolledBack:true});
    }
} catch(e) {
    console.error({phase,code:/^[0-9A-Z]{5}$/.test(e.code)?e.code:'failed'});
    process.exitCode=1;
} finally {
    for(const db of clients)await db.end().catch(()=>{});
    await memory?.close();
}
