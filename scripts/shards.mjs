// Operator CLI. No HTTP endpoint can install schemas, register projects or move records.
import fs from 'node:fs';
import pg from 'pg';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { validateUsageAuditTarget } from './audit-database-usage.mjs';
import { PRIMARY } from '../src/lib/shards/placement.mjs';
import { serverShards, shardRpc } from '../src/lib/shards/transport.mjs';
import { collect, register, step, transaction } from './shards/worker.mjs';
import { indexStep } from './shards/directory.mjs';
import { automatic } from './shards/automatic.mjs';
import { compactIdleIndex } from './shards/maintenance.mjs';
import { verifyDirectory } from './shards/verify-directory.mjs';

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
    const writer = ['run','register','collect','auto'].includes(action);
    if (writer) ensure(env.DATABASE_POOLER_URL_5432 && new URL(env.DATABASE_POOLER_URL_5432).port==='5432');
    const cfg = writer ? {...env,DATABASE_POOLER_URL_6543:undefined} :
        ref===project ? env : {NEXT_PUBLIC_SUPABASE_URL:'https://'+ref+'.supabase.co',DATABASE_URL:url};
    const { connectionString } = validateUsageAuditTarget(cfg,ref);
    const parsed = new URL(connectionString);
    ensure(parsed.pathname==='/postgres' && !parsed.search && !parsed.hash);
    const ssl = {rejectUnauthorized:true};
    const ca = env.TOKKO_SQL_CA_FILE || '.vercel/tokko-shard-prod-ca-2021.crt';
    if (env.TOKKO_SQL_CA_FILE || fs.existsSync(ca)) ssl.ca = fs.readFileSync(resolve(ca),'utf8');
    stage = 'verified TLS connection';
    // A complete ownership audit scans DB2 locators in bounded FDW fetches.
    // Keep normal operator commands on their shorter deadline.
    connection = new pg.Client({connectionString,ssl,connectionTimeoutMillis:8000,
        query_timeout:action==='profile-status'?190000:20000});
    connection.on('error',()=>{});
    await connection.connect();
    if (writer) {
        stage='operator lock';
        const lock=await connection.query("SELECT pg_try_advisory_lock(hashtextextended('tokko.shards.auto',0)) acquired");
        ensure(lock.rows[0].acquired);
        stage='check hosted operator';
        const hosted=await connection.query("SELECT to_regclass('tokko_operator.pending') IS NOT NULL AS installed");
        if (hosted.rows[0].installed) {
            const running=await connection.query(`SELECT EXISTS(SELECT FROM cron.job WHERE jobname='tokko-db2-directory' AND active)
                OR EXISTS(SELECT FROM tokko_operator.pending) AS busy`);
            ensure(!running.rows[0].busy);
            const {rows:[profile]}=await connection.query("SELECT to_regclass('tokko_operator.profile_control') IS NOT NULL AS installed");
            if (profile.installed) {
                const {rows:[owner]}=await connection.query(`SELECT mode='off' AND NOT readers_verified
                    AND NOT EXISTS(SELECT FROM public.contacts WHERE profile_version IS NOT NULL)
                    AND NOT EXISTS(SELECT FROM cron.job WHERE jobname='tokko-contact-ownership' AND active)
                    AS safe FROM tokko_operator.profile_control`);
                ensure(owner?.safe);
            }
        }
    }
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
    if (env.TOKKO_HORIZONTAL_OWNERS==='1' && !['profile-status','check'].includes(action)) {
        stage='legacy shard operations disabled on horizontal owners';
        throw Error('Unsupported legacy operation');
    }
    const shards=serverShards(project);
    const primary = {id:PRIMARY,project,state:'active',limitMB:Number(env.TOKKO_PRIMARY_LIMIT_MB||500)};
    ensure(Number.isSafeInteger(primary.limitMB) && primary.limitMB>0);
    if (action==='install') {
        const node = [primary,...shards].find(n=>n.id===arg);
        ensure(node && (!opt || opt==='--apply'));
        return install(node,opt==='--apply');
    }
    if (action==='verify-directory') {
        ensure(!arg && !opt);
        const db=await connect(project);
        stage='read-only directory comparison';
        const result=await verifyDirectory(db,shards);
        report(result);
        if (!result.pages || result.ready!==result.pages) process.exitCode=2;
        return;
    }
    if (action==='profile-status') {
        ensure(!arg && !opt);
        const db=await connect(project);
        stage='read-only profile ownership audit';
        async function auditOnce() {
            await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
            try {
                await db.query("SET LOCAL statement_timeout='180s'");
                const {rows:[layout]}=await db.query("SELECT relkind='v' AS routed FROM pg_class WHERE oid='public.contacts'::regclass");
                if (layout.routed) {
                    stage='read-only horizontal ownership audit';
                    const {rows:[monitor]}=await db.query(`SELECT
                        (SELECT max(version) FROM horizontal.routing_migrations) AS routing_version,
                        to_regprocedure('horizontal.online_exclusion()') IS NOT NULL AS online,
                        to_regprocedure('public.tokko_capacity_status()') IS NOT NULL AS installed`);
                    const balance=monitor.installed
                        ? (await db.query("SELECT public.tokko_capacity_status()->'balance' AS status")).rows[0].status
                        : null;
                    const {rows:[summary]}=await db.query(`WITH contacts AS MATERIALIZED (
                        SELECT id,page_id,psid,owner_node,bucket,epoch FROM horizontal.all_contacts
                    ), members AS MATERIALIZED (
                        SELECT campaign_id,contact_id,status,'primary' node FROM horizontal.live_campaign_recipients
                        UNION ALL SELECT campaign_id,contact_id,status,'db2' node FROM horizontal_peer.live_campaign_recipients
                        ${monitor.online?'WHERE owner_bucket<>(SELECT horizontal.online_exclusion())':''}
                    ), drafts AS (
                        SELECT c.id,c.last_error LIKE 'Stopped manually.%' stopped,
                            count(m.contact_id) FILTER(WHERE m.status IN ('pending','processing')) n,
                            c.total_recipients-coalesce(c.sent_count,0)-coalesce(c.failed_count,0) expected
                        FROM public.campaigns c LEFT JOIN members m ON m.campaign_id=c.id
                        WHERE c.status='draft' AND NOT coalesce(c.is_loop,false) GROUP BY c.id
                    )
                    SELECT 'horizontal' AS mode, horizontal.assert_layout() AS active,
                        count(*)::int contacts,
                        count(*) FILTER(WHERE owner_node='primary')::int primary_owned,
                        count(*) FILTER(WHERE owner_node='db2')::int db2_owned,
                        (count(*)-count(DISTINCT (page_id,psid)))::int duplicate_identities,
                        (count(*)-count(DISTINCT id))::int duplicate_ids,
                        count(*) FILTER(WHERE o.node IS DISTINCT FROM c.owner_node OR
                            c.bucket<>horizontal.bucket_for(page_id,psid))::int misplaced,
                        (SELECT count(*)::int FROM members WHERE status='pending') queued,
                        (SELECT count(*)::int FROM drafts WHERE n IS DISTINCT FROM expected) draft_discrepancies,
                        (SELECT count(*)::int FROM drafts WHERE stopped) manual_stops,
                        (SELECT coalesce(sum(n),0)::int FROM drafts WHERE stopped) stopped_memberships,
                        (SELECT (count(*)-count(DISTINCT (campaign_id,contact_id)))::int FROM members) duplicate_memberships,
                        (SELECT count(*)::int FROM members m LEFT JOIN contacts a ON m.contact_id=a.id
                            LEFT JOIN public.campaigns g ON m.campaign_id=g.id
                            WHERE a.owner_node IS DISTINCT FROM m.node OR a.page_id IS DISTINCT FROM g.page_id) broken_references,
                        (SELECT count(*)::int FROM horizontal.dispatch_holds) dispatch_holds
                        FROM contacts c LEFT JOIN horizontal.owners o USING(bucket,epoch)`);
                    return {...summary,routing_version:monitor.routing_version,
                        primary_ready_buckets:balance?.primary ?? null,db2_ready_buckets:balance?.db2 ?? null,
                        automatic_moves:balance ? balance.enabled && balance.scheduled : null,
                        transfer_pending:balance?.pending ?? null};
                }
                ensure(env.TOKKO_HORIZONTAL_OWNERS!=='1');
                const {rows:[control]}=await db.query(`SELECT c.mode,c.activated,c.readers_verified,c.last_run,c.moved,c.restored,
                    j.active,j.schedule, EXISTS(SELECT FROM app_private.shard_registry r WHERE r.node='db2'
                        AND r.project=$1 AND 'host=db.'||r.project||'.supabase.co'=ANY(f.srvoptions)
                        AND 'sslmode=verify-full'=ANY(f.srvoptions)) AS bound,
                    (SELECT count(*)::int FROM cron.job_run_details d WHERE d.jobid=j.jobid
                        AND d.status='failed' AND d.start_time>=now()-interval '24 hours') failed_runs_24h
                    FROM tokko_operator.profile_control c CROSS JOIN pg_foreign_server f
                    LEFT JOIN cron.job j ON j.jobname='tokko-contact-ownership'
                    WHERE f.srvname='tokko_profile_store'`,[shards.find(n=>n.id==='db2')?.project]);
                ensure(control?.bound);
                const {rows:[counts]}=await db.query(`SELECT count(*)::int contacts,
                    (count(*)-count(DISTINCT (page_id,psid)))::int duplicate_identities,
                    count(*) FILTER(WHERE profile_version IS NULL)::int primary_owned,
                    count(profile_version)::int db2_owned,
                    (count(profile_version)-count(DISTINCT profile_version))::int duplicate_versions,
                    count(*) FILTER(WHERE profile_pending)::int pending_edits,
                    (count(*) FILTER(WHERE page_id IS NOT NULL AND psid<>''
                        AND jsonb_typeof(best_contact_hours) IS DISTINCT FROM 'string')/2)::int db2_target,
                    (SELECT count(*)::int FROM public.campaign_recipients) queued
                    FROM public.contacts`);
                const {rows:[audit]}=await db.query(`WITH remote AS MATERIALIZED (
                    SELECT version,contact_id,page_id,psid FROM tokko_operator.remote_profiles
                ), owners AS (
                    SELECT id,page_id,psid,profile_version FROM public.contacts WHERE profile_version IS NOT NULL
                ) SELECT count(*) FILTER(WHERE o.id IS NOT NULL AND
                    (r.contact_id,r.page_id,r.psid) IS DISTINCT FROM (o.id,o.page_id,o.psid))::int broken_references,
                    count(*) FILTER(WHERE o.id IS NULL AND t.version IS NULL)::int unreferenced,
                    count(*) FILTER(WHERE t.version IS NOT NULL AND o.id IS NOT NULL)::int retired_but_live,
                    count(*) FILTER(WHERE t.version IS NOT NULL)::int retired
                    FROM owners o FULL JOIN remote r ON r.version=o.profile_version
                    LEFT JOIN tokko_operator.profile_retired t ON t.version=r.version`);
                return {...control,...counts,...audit};
            } finally { await db.query('ROLLBACK'); }
        }
        // The first FDW statement can see a newer DB2 snapshot than the
        // primary. Recheck a discrepancy in a fresh transaction, without
        // holding up the writer or suppressing a persistent mismatch.
        let result=await auditOnce();
        const retried=!!(result.unreferenced || result.broken_references || result.retired_but_live);
        if (retried) {
            await sleep(1500);
            result=await auditOnce();
        }
        report({readOnly:true,retried,...result});
        if (result.duplicate_identities || result.duplicate_ids || result.duplicate_memberships || result.misplaced ||
            result.duplicate_versions || result.broken_references || result.draft_discrepancies ||
            result.unreferenced || result.retired_but_live || result.failed_runs_24h ||
            (result.mode!=='horizontal' && result.active && (!result.readers_verified || result.mode==='off'))) process.exitCode=2;
        return;
    }
    if (action==='hosted-status') {
        ensure(!arg && !opt);
        const db=await connect(project);
        stage='hosted directory status';
        const result=(await db.query(`SELECT j.active, j.schedule, s.activated, s.last_status,
            s.last_ok, s.failures, s.refreshed, s.retry_after, s.store_bytes,
            p.mode, p.indexing, p.layout=s.layout AS matches,
            EXISTS(SELECT FROM app_private.shard_registry WHERE node='db2' AND project=s.project
                AND project=$1) AS bound,
            pg_database_size(current_database()) AS primary_bytes,
            (SELECT count(*) FROM app_private.shard_directory) AS buckets,
            (SELECT coalesce(sum(total),0) FROM app_private.shard_directory) AS indexed_contacts,
            (SELECT count(*) FROM app_private.shard_split_pages) AS pages,
            (SELECT count(*) FROM app_private.shard_dirty) AS outstanding_edits,
            (SELECT count(*) FROM app_private.shard_retired WHERE eligible_at<=now()) AS expired,
            (SELECT sent FROM tokko_operator.pending) AS pending_since,
            (SELECT r.status FROM cron.job_run_details r WHERE r.jobid=j.jobid
                ORDER BY start_time DESC LIMIT 1) AS last_cron_result,
            (SELECT count(*) FROM cron.job_run_details r WHERE r.jobid=j.jobid
                AND r.status='failed' AND start_time>=now()-interval '24 hours') AS failed_runs_24h,
            coalesce(s.last_ok<now()-interval '13 hours',true) AS stale
            FROM tokko_operator.state s CROSS JOIN app_private.shard_progress p
            LEFT JOIN cron.job j ON j.jobname='tokko-db2-directory'`,
            [shards.find(node=>node.id==='db2')?.project])).rows[0];
        ensure(result);
        report({readOnly:true,...result});
        if (!result.active || !result.matches || !result.bound || result.mode!=='directory' ||
            !result.indexing || result.failures || result.last_cron_result==='failed' ||
            (result.activated && (result.stale || result.last_status!=='verified'))) process.exitCode=2;
        return;
    }
    if (action==='auto') {
        ensure(!arg && !opt);
        const db=await connect(project);
        stage='automatic maintenance';
        await db.query("SET lock_timeout='750ms'; SET statement_timeout='15s'");
        const maintenance=await compactIdleIndex(db,primary.limitMB).catch(()=>'check-index-health');
        stage='automatic sharding';
        const result=await automatic(db,primary,shards,{
            ready:env.TOKKO_SHARD_READERS_READY, token:env.TOKKO_DB2_MANAGEMENT_TOKEN,
            rpc:async (store,operation,args)=>{
                stage='store '+operation;
                const value=await shardRpc(store,operation,args,(url,init)=>
                    fetch(url,{...init,signal:AbortSignal.timeout(20000)}));
                stage='automatic sharding';
                return value;
            }
        });
        report({maintenance,...result});
        if (!['below-threshold','idle','in-progress','directory-only','restore-requested','restoring'].includes(result.status)) process.exitCode=2;
        return;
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
            report({readOnly:true,coordinatorInstalled:meta.ready,nodes:nodes.map(({id,usedMB,limitMB,state})=>
                ({id,usedMB,limitMB,state,accepting:state==='active' && usedMB<limitMB*0.85}))});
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
catch (error) {
    const code = /^[0-9A-Z]{5}$/.test(error?.code) ? ' ('+error.code+')' : '';
    console.error('Shard operation stopped during '+stage+code+'. Check the private configuration and docs/sharding.md.');
    process.exitCode=1;
}
finally { if(connection) await connection.end().catch(()=>{}); }
