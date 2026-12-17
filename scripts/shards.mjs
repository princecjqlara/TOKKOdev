// Operator CLI. No HTTP endpoint can install schemas, register projects or move records.
import fs from 'node:fs';
import pg from 'pg';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { validateUsageAuditTarget } from './audit-database-usage.mjs';
import { PRIMARY } from '../src/lib/shards/placement.mjs';
import { serverShards, shardRpc } from '../src/lib/shards/transport.mjs';
import { collect, fingerprint, register, step, transaction } from './shards/worker.mjs';
import { indexStep } from './shards/directory.mjs';

const project = JSON.parse(fs.readFileSync(new URL('../config/deployment.json',import.meta.url),'utf8')).databaseProject;
const env = process.env;
const [action='check', arg, opt, extra] = process.argv.slice(2);
let stage = 'validate options';
const ensure = condition => { if (!condition) throw Error('Guard rejected operation'); };
const statement = name => fs.readFileSync(new URL('../database/shards/'+name+'.sql',import.meta.url),'utf8');
const report = data => console.log(JSON.stringify(data));
let connection;
async function connect(ref, url) {
    stage = 'validate SQL project';
    const cfg = ref===project ? env : {NEXT_PUBLIC_SUPABASE_URL:'https://'+ref+'.supabase.co',DATABASE_URL:url};
    const { connectionString } = validateUsageAuditTarget(cfg,ref);
    const parsed = new URL(connectionString);
    ensure(parsed.pathname==='/postgres' && !parsed.search && !parsed.hash);
    const ssl = {rejectUnauthorized:true};
    const ca = env.TOKKO_SQL_CA_FILE || '.vercel/tokko-shard-prod-ca-2021.crt';
    if (env.TOKKO_SQL_CA_FILE || fs.existsSync(ca)) ssl.ca = fs.readFileSync(resolve(ca),'utf8');
    stage = 'verified TLS connection';
    connection = new pg.Client({connectionString,ssl,connectionTimeoutMillis:8000,query_timeout:20000});
    connection.on('error',()=>{});
    await connection.connect();
    return connection;
}

async function install(node,commit) {
    const local = node.id===PRIMARY;
    const db = await connect(node.project,env.TOKKO_NEW_DATABASE_URL);
    stage = 'migration ledger';
    const exists = (await db.query(local
        ? "SELECT EXISTS(SELECT FROM app_private.schema_migrations WHERE version='20261216_002') AS ready"
        : "SELECT to_regclass('tokko_store.identity') IS NOT NULL AS ready")).rows[0].ready;
    if (exists) {
        if (local) await db.query('SELECT public.tokko_shard_progress()');
        else await db.query('SELECT public.tokko_shard_status($1,$2)',[node.id,node.project]);
        report({node:node.id,alreadyInstalled:true});
        return;
    }
    const migrate = async () => {
        await db.query("SELECT set_config('tokko.node',$1,true),set_config('tokko.project',$2,true)",[node.id,node.project]);
        await db.query(statement(local?'coordinator':'store'));
        await db.query(statement(local?'directory':'search'));
        if (local) await db.query('SELECT public.tokko_shard_progress()');
        else await db.query('SELECT public.tokko_shard_status($1,$2)',[node.id,node.project]);
    };
    stage = 'rollback preflight';
    await transaction(db,migrate,true);
    if (commit) {
        stage='backup confirmation';
        ensure(env.TOKKO_BACKUP_VERIFIED_FOR===node.project);
        stage='apply missing schema';
        await transaction(db,migrate);
    }
    report({node:node.id,rollbackPreflight:true,installed:commit});
}

async function main() {
    ensure(!extra);
    const shards=serverShards(project);
    const primary = {id:PRIMARY,project,state:'active',limitMB:Number(env.TOKKO_PRIMARY_LIMIT_MB||500)};
    ensure(Number.isSafeInteger(primary.limitMB) && primary.limitMB>0);
    if (action==='install') {
        const node = [primary,...shards].find(n=>n.id===arg);
        ensure(node && (!opt || opt==='--apply'));
        return install(node,opt==='--apply');
    }
    ensure(['check','register','run','collect'].includes(action));
    if (action==='check' || action==='collect') ensure(!arg && !opt);
    else ensure(['balance','growth','restore'].includes(arg));
    if (action==='register') ensure(!opt);
    const cycles=Number(opt||1);
    ensure(Number.isInteger(cycles) && cycles>=1 && cycles<=1000);
    const db=await connect(project);
    if (action!=='check') {
        stage='validate active readers';
        ensure(shards.length>0 && env.TOKKO_SHARD_READERS_READY===project);
    }
    for(let i=0;i<cycles;i++) {
        stage='verify projects';
        const meta=(await db.query(`SELECT pg_database_size(current_database())::float8 AS bytes,
            EXISTS(SELECT FROM app_private.schema_migrations WHERE version='20261216_002') AS ready`)).rows[0];
        const nodes=[{...primary,healthy:true,usedMB:meta.bytes/1e6}];
        for (const store of shards) {
            stage='check store '+store.id;
            const status=await shardRpc(store,'status',{});
            ensure(status.version===1 && Number.isSafeInteger(status.usedBytes) && status.usedBytes>0);
            nodes.push({...store,healthy:true,usedMB:status.usedBytes/1e6});
        }
        if (action==='check') {
            stage='verify shard registry and worker state';
            const status=meta.ready ? (await db.query(`SELECT mode,layout,restricted,last_run,moved,
                (SELECT count(*)::int FROM app_private.shard_pending) AS pending,
                (SELECT count(*)::int FROM app_private.shard_directory) AS buckets,
                (SELECT coalesce(jsonb_object_agg(node,project),'{}') FROM app_private.shard_registry) AS registry
                FROM app_private.shard_progress`)).rows[0] : null;
            ensure(!meta.ready || status);
            const mode=status?.mode ?? 'disabled';
            const registryMatches=Boolean(status && Object.keys(status.registry).length===shards.length &&
                shards.every(n=>status.registry[n.id]===n.project));
            const layoutMatches=mode==='disabled' ? null : status.layout===fingerprint(nodes,mode);
            const enabled=registryMatches && layoutMatches && ['growth','balance'].includes(mode);
            report({readOnly:true,coordinatorInstalled:meta.ready,mode,registryMatches,layoutMatches,
                lastRun:status?.last_run ?? null,moved:status?.moved ?? 0,pending:status?.pending ?? 0,
                searchBuckets:status?.buckets ?? 0,nodes:nodes.map(({id,usedMB,limitMB,state})=>{
                    const threshold=status?.restricted.includes(id) ? 0.75 : 0.85;
                    const capacityAvailable=state==='active' && usedMB<limitMB*threshold;
                    return {id,usedMB,limitMB,state,capacityAvailable,
                        accepting:Boolean(enabled && capacityAvailable)};
                })});
            if (meta.ready && (!registryMatches || layoutMatches===false)) process.exitCode=1;
            return;
        }
        stage='coordinator ledger';
        ensure(meta.ready);
        stage=action;
        if (action==='register') return report({changed:await register(db,nodes,arg),mode:arg});
        if (action==='collect') return report({processed:await collect(db,nodes)});
        if (arg==='restore') ensure(primary.limitMB*0.9>nodes[0].usedMB);
        const result=await step(db,nodes,arg);
        const directory=await indexStep(db,nodes,arg);
        report({...result,indexed:directory.indexed,idle:result.idle && directory.idle});
        if (result.idle && directory.idle) break;
        if (i+1<cycles) await sleep(500);
    }
}
try { await main(); }
catch { console.error('Shard operation stopped during '+stage+'. Check the private configuration and docs/sharding.md.'); process.exitCode=1; }
finally { if(connection) await connection.end().catch(()=>{}); }
