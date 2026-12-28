// Operator-only, read-only comparison of every published DB2 search bucket.
// Compare canonical PostgreSQL JSONB digests without downloading contact data.
import fs from 'node:fs';
import pg from 'pg';
import { validateUsageAuditTarget } from './audit-database-usage.mjs';
import { serverShards } from '../src/lib/shards/transport.mjs';

const env=process.env;
const primary=JSON.parse(fs.readFileSync(new URL('../config/deployment.json',import.meta.url))).databaseProject;
const clients=[];
async function open(settings,project) {
    const {connectionString}=validateUsageAuditTarget(settings,project);
    const url=new URL(connectionString);
    if (url.search || url.hash || url.pathname!=='/postgres' || url.port!=='5432') throw Error();
    const ca=fs.readFileSync(env.TOKKO_SQL_CA_FILE||'.vercel/tokko-shard-prod-ca-2021.crt','utf8');
    const client=new pg.Client({connectionString,ssl:{ca,rejectUnauthorized:true},connectionTimeoutMillis:9000,query_timeout:55000});
    clients.push(client);
    client.on('error',()=>{});
    await client.connect();
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout='45s'; SET LOCAL lock_timeout='750ms'");
    return async (sql,args=[]) => (await client.query(sql,args)).rows;
}
let phase='binding';
try {
    const stores=serverShards(primary);
    if (stores.length!==1 || stores[0].id!=='db2') throw Error();
    const ref=stores[0].project;
    const source=await open({...env,DATABASE_POOLER_URL_6543:undefined},primary);
    const [binding]=await source(`SELECT EXISTS(SELECT FROM app_private.shard_registry
        WHERE node='db2' AND project=$1) AS valid`,[ref]);
    if (!binding.valid) throw Error();
    const target=await open({DATABASE_URL:env.TOKKO_DB2_DATABASE_POOLER_URL_5432,
        NEXT_PUBLIC_SUPABASE_URL:env.TOKKO_DB2_SUPABASE_URL},ref);
    if (!(await target("SELECT 1 FROM tokko_store.identity WHERE node='db2' AND project=$1 AND version=1",[ref])).length) throw Error();
    phase='primary comparison';
    const [counts]=await source(`SELECT count(*)::int AS contacts,
        count(DISTINCT c.page_id)::int AS pages,
        count(*) FILTER(WHERE p.page_id IS NULL OR c.psid IS NULL)::int AS untracked
        FROM public.contacts c LEFT JOIN app_private.shard_split_pages p ON p.page_id=c.page_id`);
    const slots=await source(`WITH data AS (
        SELECT c.page_id,c.id,c.name,app_private.shard_bucket(c.page_id,c.psid)%p.bucket_count AS bucket,
            coalesce((extract(epoch FROM c.last_interaction_at)*1000000)::bigint::text,'-9223372036854775808') AS stamp
        FROM public.contacts c JOIN app_private.shard_split_pages p USING(page_id)
    ), groups AS (
        SELECT page_id,bucket,count(*)::int AS total,
            jsonb_agg(jsonb_build_object('id',id,'name',name,'stamp',stamp) ORDER BY id) AS entries
        FROM data GROUP BY page_id,bucket
    )
    SELECT p.page_id,b.bucket,d.token,d.total AS published,coalesce(g.total,0) AS total,
        encode(sha256(convert_to(coalesce(g.entries,'[]')::text,'UTF8')),'hex') AS digest,
        EXISTS(SELECT FROM app_private.shard_dirty x WHERE x.page_id=p.page_id AND x.bucket=b.bucket) AS dirty
    FROM app_private.shard_split_pages p CROSS JOIN generate_series(0,p.bucket_count-1) b(bucket)
    LEFT JOIN groups g ON g.page_id=p.page_id AND g.bucket=b.bucket
    LEFT JOIN app_private.shard_directory d ON d.page_id=p.page_id AND d.bucket=b.bucket AND d.node='db2'`);
    phase='DB2 comparison';
    const rows=await target(`SELECT page_id,token,jsonb_array_length(entries) AS total,
        encode(sha256(convert_to(entries::text,'UTF8')),'hex') AS digest
        FROM tokko_store.directory WHERE token=ANY($1::text[])`,[slots.map(row=>row.token).filter(Boolean)]);
    const remote=new Map(rows.map(row=>[row.token,row]));
    const result={readOnly:true,...counts,buckets:slots.length,matchedContacts:0,matchedBuckets:0,
        missing:0,wrongOwnerOrCount:0,pendingEdits:0,unexpectedMismatches:0};
    const seen=new Set();
    for (const slot of slots) {
        const row=remote.get(slot.token);
        if (!row) result.missing++;
        else if (seen.has(slot.token)||row.page_id!==slot.page_id||row.total!==slot.published) result.wrongOwnerOrCount++;
        else if (row.digest===slot.digest && row.total===slot.total) {
            result.matchedContacts+=row.total;
            result.matchedBuckets++;
        } else if (slot.dirty) result.pendingEdits++;
        else result.unexpectedMismatches++;
        seen.add(slot.token);
    }
    console.log(JSON.stringify(result));
    if (result.untracked || result.missing || result.wrongOwnerOrCount || result.unexpectedMismatches) process.exitCode=1;
    else if (result.pendingEdits || result.matchedContacts!==result.contacts) process.exitCode=2;
} catch {
    console.error('Read-only directory audit stopped during '+phase+'.');
    process.exitCode=1;
} finally {
    await Promise.all(clients.map(async client=>{
        if (client.readyForQuery) await client.query('ROLLBACK').catch(()=>{});
        await client.end().catch(()=>{});
    }));
}
