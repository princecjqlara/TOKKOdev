// Operator entrypoint for the maintained pair only. Run from the maintained
// checkout with .env.local. Never log row values, environment or raw SQL errors.
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import {validateUsageAuditTarget} from '../audit-database-usage.mjs';
import {authenticate,openArchive} from './backup-pair.mjs';
import {ensure,sql} from './clone-client.mjs';
import {relations} from './move.mjs';
import {split,signature} from './split-pair.mjs';

const [action='status',id]=process.argv.slice(2);
const refs=['ucirfbweulbvjxmvtiox','loqtapnuzakkpadpdpqn'];
const clients=[];
const root=path.resolve('.vercel/private-backups');
const paused=['tokko-database-maintenance','tokko-expired-subaccounts','tokko-messaging-auto-tag','tokko-campaign-delivery','tokko-saved-data-workers','tokko-db2-directory','tokko-contact-ownership'];
const legacy=paused.slice(-2);
const indexes=['idx_contacts_name_trgm','idx_contacts_last_interaction','idx_contacts_page_first_interaction','idx_contacts_page_last_interaction','idx_contacts_page_last_inbound'];
const rows=async(db,s,args=[])=> (await db.query(s,args)).rows;
const one=async(db,s,args=[])=>{const r=await rows(db,s,args);ensure(r.length===1);return r[0]};
let phase='identity';
async function connect(i){
    const uri=i?process.env.TOKKO_DB2_DATABASE_POOLER_URL_5432:validateUsageAuditTarget({...process.env,DATABASE_POOLER_URL_6543:null},refs[0]).connectionString;
    const url=new URL(uri);
    ensure(url.username==='postgres.'+refs[i]&&url.protocol==='postgresql:'&&url.port==='5432'&&url.hostname.endsWith('.pooler.supabase.com')&&url.pathname==='/postgres'&&!url.search&&!url.hash);
    const db=new pg.Client({connectionString:uri,ssl:{ca:fs.readFileSync('.vercel/tokko-shard-prod-ca-2021.crt','utf8'),rejectUnauthorized:true},connectionTimeoutMillis:25000,keepAlive:true,keepAliveInitialDelayMillis:8000});
    db.on('error',()=>{});clients.push(db);await db.connect();
    await db.query("SET TIME ZONE 'UTC';SET application_name='tokko_cutover';SET lock_timeout='5s';SET statement_timeout='8min';SET idle_in_transaction_session_timeout='14min';SET work_mem='12MB'");
    const a=await one(db,i?
        "SELECT (SELECT max(version) FROM tokko_store.schema_migrations) v,(SELECT max(version) FROM horizontal.schema_migrations) owner FROM tokko_store.identity WHERE node='db2' AND project=$1":
        "SELECT (SELECT max(version) FROM app_private.schema_migrations) v FROM app_private.shard_registry WHERE node='db2' AND project=$1",[refs[1]]);
    ensure(i?a.v==='20261228_006'&&a.owner==='20261229_002':a.v==='20261228_005');
    return db;
}
async function maintenance(){
    const r=await fetch('https://tokkomessenger.vercel.app/api/contacts',{redirect:'manual',signal:AbortSignal.timeout(15000)});
    ensure(r.status===503&&r.headers.get('x-tokko-maintenance')==='owners');
}
async function run(){
    const [p,b]=await Promise.all([connect(0),connect(1)]);
    const ledger=async db=>(await one(db,'SELECT max(version) version FROM horizontal.routing_migrations')).version;
    const state=async()=>one(p,"SELECT (SELECT relkind FROM pg_class WHERE oid='public.contacts'::regclass) kind,(SELECT count(*)::int FROM horizontal.owners WHERE state='ready' AND node='primary') local");
    const before=async()=>{const s=await state();ensure(s.kind==='r'&&s.local===4096&&await ledger(p)==='20261229_003')};
    const after=async()=>{const s=await state();ensure(s.kind==='v'&&s.local===2048&&['20261229_004/20261229_003','20261229_005/20261229_004'].includes(await ledger(p)+'/'+await ledger(b)))};
    const running=async()=>rows(p,"SELECT jobname,active FROM cron.job WHERE jobname=ANY($1) ORDER BY 1",[paused]);
    const idle=async()=>one(p,"SELECT (SELECT count(*) FROM public.pages WHERE campaign_delivery_lease_until>now() OR messaging_auto_tag_lease_until>now()) pages,(SELECT count(*) FROM public.page_contact_imports WHERE lease_until>now()) imports,(SELECT count(*) FROM public.page_sync_leases WHERE expires_at>now()) sync,(SELECT count(*) FROM public.campaigns WHERE status IN ('sending','scheduled') OR loop_status='active') campaigns,(SELECT count(*) FROM net.http_request_queue) net,(SELECT count(*) FROM cron.job_run_details d JOIN cron.job j USING(jobid) WHERE j.jobname=ANY($1) AND d.status='running') jobs",[paused]);
    const gate=async()=>{
        await maintenance();
        const jobs=await running();ensure(jobs.length===paused.length&&jobs.every(r=>!r.active));
        const busy=await idle();ensure(Object.values(busy).every(x=>Number(x)===0));
    };
    const space=async db=>Number((await one(db,'SELECT pg_database_size(current_database()) bytes')).bytes);
    if(action==='status'){
        console.log({state:await state(),ledger:[await ledger(p),await ledger(b)],bytes:[await space(p),await space(b)],active:(await running()).filter(x=>x.active).map(x=>x.jobname),busy:await idle()});
        return;
    }
    ensure(/^pair-\d+$/.test(id));
    const dir=path.join(root,id);
    const manifest=JSON.parse(fs.readFileSync(path.join(dir,'manifest.json'),'utf8'));
    ensure(manifest.length===4&&new Set(manifest.map(x=>x.name)).size===4);
    const readMeta=async name=>{
        const [src,dec]=openArchive(dir,manifest.find(x=>x.name===name+'-meta')),buf=[];
        for await(const chunk of src.pipe(dec))buf.push(chunk);
        return JSON.parse(Buffer.concat(buf).toString());
    };
    const job=async(active,list)=>{
        await p.query('BEGIN');
        const result=await rows(p,"SELECT cron.alter_job(jobid,active:=$2) FROM cron.job WHERE jobname=ANY($1) AND active<>$2",[list,active]);
        ensure(result.length===list.length);
        await p.query("COMMIT");
    };
    phase=action;
    if(action==='pause'){
        await maintenance();await before();ensure(await ledger(b)==='20261229_002');
        const a=await readMeta('primary');
        ensure(Date.now()-Date.parse(a.at)<3600000&&paused.every(n=>a.jobs.some(j=>j.jobname===n&&j.active)));
        const jobs=await running();ensure(jobs.length===paused.length&&jobs.every(r=>r.active));
        await job(false,paused);console.log({paused:paused.length});return;
    }
    if(action==='cancel'||action==='resume'){
        if(action==='cancel'){await before();ensure(await ledger(b)==='20261229_002')}
        else await after();
        const jobs=await running();ensure(jobs.length===paused.length&&jobs.every(r=>!r.active));
        const list=action==='cancel'?paused:paused.filter(n=>!legacy.includes(n));
        await job(true,list);console.log({resumed:list});return;
    }
    await gate();
    ensure((await one(p,"SELECT pg_try_advisory_lock(hashtextextended('tokko.owner.cutover',0)) ok")).ok);
    if(action==='page-count'){
        await after();
        for(const x of manifest)await authenticate(dir,x);
        const [a,z]=await Promise.all([readMeta('primary'),readMeta('db2')]);
        ensure(a.routing.at(-1).version==='20261229_004'&&z.routing.at(-1).version==='20261229_003');
        ensure(Number(z.counts[0].owned)>0&&Number(z.counts[0].profiles)===0);
        const [peer,main]=sql('page-count').split('-- COORDINATOR ONLY');
        for(const [db,ddl] of [[b,peer],[p,main]]){
            await db.query('BEGIN');await db.query(ddl);await db.query('ROLLBACK');
        }
        const page=(await one(p,'SELECT page_id FROM horizontal.contacts GROUP BY page_id ORDER BY count(*) DESC LIMIT 1')).page_id;
        const count=async db=>Number((await one(db,'SELECT count(*) n FROM horizontal.contacts WHERE page_id=$1',[page])).n);
        const expected=await count(p)+await count(b);
        await b.query('BEGIN');await b.query(peer);await b.query('COMMIT');
        await p.query('BEGIN');await p.query(main);
        await p.query('SET LOCAL ROLE service_role');
        ensure(Number((await one(p,'SELECT public.tokko_horizontal_page_count($1) n',[page])).n)===expected);
        await p.query('RESET ROLE;COMMIT');
        console.log({pageCount:true,rollbackTested:true});return;
    }
    const idxFile=path.join(dir,'contact-indexes.json'),stageFile=path.join(dir,'owner-stage.json');
    const indexList=async()=>rows(p,"SELECT c.relname name, pg_get_indexdef(c.oid) ddl FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE i.indrelid=coalesce(to_regclass('horizontal.contacts'),to_regclass('public.contacts')) AND c.relname=ANY($1) AND NOT i.indisunique AND i.indisvalid AND NOT i.indisreplident ORDER BY 1",[indexes]);
    if(action==='indexes'){
        const s=await state();if(s.kind==='v')await after();else await before();
        const ns=s.kind==='v'?'horizontal':'public';
        const saved=JSON.parse(fs.readFileSync(idxFile,'utf8'));
        ensure(saved.length===indexes.length);
        for(const {name,ddl} of saved){
            ensure(indexes.includes(name)&&ddl.startsWith('CREATE INDEX '+name+' ON public.contacts USING ')&&!ddl.includes(';'));
            if(!(await indexList()).some(x=>x.name===name))await p.query(ddl.replace(' ON public.contacts USING ',' ON '+ns+'.contacts USING '));
        }
        ensure((await indexList()).length===indexes.length);
        console.log({indexes:indexes.length});return;
    }

    if(action==='unstage'){
        await before();ensure(await ledger(b)==='20261229_003');
        const {expected,digests,target}=JSON.parse(fs.readFileSync(stageFile,'utf8'));
        await p.query('BEGIN; LOCK TABLE public.contacts,public.campaign_recipients IN SHARE MODE NOWAIT');
        await b.query('BEGIN; LOCK TABLE '+relations.map(t=>'horizontal.'+t).join(',')+',horizontal.buckets IN ACCESS EXCLUSIVE MODE NOWAIT');
        ensure((await one(p,'SELECT (SELECT count(*) FROM public.contacts)=$1 AND (SELECT count(*) FROM public.campaign_recipients)=$2 ok',[expected.contacts,expected.campaign_recipients])).ok);
        ensure((await one(b,'SELECT count(*)=2048 AND bool_and(bucket=ANY($1) AND active AND epoch=2) AND NOT EXISTS(SELECT FROM horizontal.queue_leases) AND NOT EXISTS(SELECT FROM horizontal.receipt_outbox) ok FROM horizontal.buckets',[target])).ok);
        for(const t of relations){
            const a=await signature(b,'horizontal.'+t);
            ensure(a.n===digests[t].n&&a.hash===digests[t].hash);
        }
        for(const t of [...relations].reverse())ensure((await b.query('DELETE FROM horizontal.'+t)).rowCount===digests[t].n);
        await b.query("DELETE FROM horizontal.buckets;DELETE FROM horizontal.routing_migrations WHERE version='20261229_003';COMMIT");
        await p.query('ROLLBACK');
        fs.renameSync(stageFile,stageFile+'.reversed-'+Date.now());
        console.log({reversed:true});return;
    }
    if(action==='compact'){
        await after();
        for(const t of ['tokko_inquiry_events','campaign_delivery_failures','campaign_recipients','contact_tags','contacts']){
            ensure(Number((await one(p,"SELECT pg_database_size(current_database())+pg_total_relation_size($1::regclass) peak",['horizontal.'+t])).peak)<475000000);
            await p.query('VACUUM (FULL, ANALYZE) horizontal.'+t);
            console.log({compact:t,bytes:await space(p)});
        }
        return;
    }
    if(action==='retire'){
        await after();
        const {expected}=JSON.parse(fs.readFileSync(stageFile,'utf8'));
        ensure((await one(p,"SELECT NOT EXISTS(SELECT FROM horizontal.dispatch_holds) AND NOT EXISTS(SELECT FROM tokko_operator.profile_retired) AND EXISTS(SELECT FROM tokko_operator.profile_control WHERE mode='off' AND NOT readers_verified) ok")).ok);
        await b.query('BEGIN; LOCK TABLE tokko_store.contact_profiles,tokko_store.directory,tokko_store.directory_receipts,tokko_store.profile_updates IN SHARE ROW EXCLUSIVE MODE NOWAIT');
        ensure((await one(b,"SELECT NOT EXISTS(SELECT FROM tokko_store.profile_updates) AND NOT EXISTS(SELECT FROM tokko_store.objects) AND NOT EXISTS(SELECT FROM horizontal.queue_leases) ok")).ok);
        const a=await one(p,"SELECT count(*)::int n,count(*) FILTER(WHERE c.id IS NULL OR (to_jsonb(c)-'profile_pending'-'profile_version') IS DISTINCT FROM r.body)::int diff FROM tokko_operator.remote_profiles r LEFT JOIN public.contacts c ON c.id=r.contact_id AND c.page_id=r.page_id AND c.psid=r.psid");
        ensure(!a.diff&&a.n===expected.profiles&&a.n>0);
        ensure((await b.query('DELETE FROM tokko_store.contact_profiles')).rowCount===a.n);
        await b.query('DELETE FROM tokko_store.directory;DELETE FROM tokko_store.directory_receipts;COMMIT');
        console.log({retired:a.n});
        for(const t of ['contact_profiles','directory','directory_receipts'])await b.query('VACUUM (FULL, ANALYZE) tokko_store.'+t);
        console.log({db2Bytes:await space(b)});return;
    }
    ensure(action==='convert');
    await before();ensure(await ledger(b)==='20261229_002');
    ensure(!fs.existsSync(stageFile));
    phase='verify backup';
    for(const x of manifest)await authenticate(dir,x);
    const [a,z]=await Promise.all([readMeta('primary'),readMeta('db2')]);
    ensure([a,z].every(m=>Date.now()-Date.parse(m.at)<2700000&&Date.now()>=Date.parse(m.at)));
    ensure(paused.every(n=>a.jobs.some(j=>j.jobname===n&&!j.active)));
    const counts=a.counts[0];
    ensure(Number(z.counts[0].owned)===0&&Number(z.counts[0].profiles)>0);
    ensure((await one(p,"SELECT (SELECT count(*) FROM public.contacts)=$1 AND (SELECT count(*) FROM public.campaign_recipients)=$2 AND (SELECT count(*) FROM public.contacts WHERE profile_version IS NOT NULL)=$3 AND NOT EXISTS(SELECT FROM public.contacts WHERE profile_pending) AND NOT EXISTS(SELECT FROM tokko_operator.profile_retired) ok",[counts.contacts,counts.queue,z.counts[0].profiles])).ok);
    phase='index space';
    if(!fs.existsSync(idxFile)){
        const saved=await indexList();ensure(saved.length===indexes.length);
        for(const {name,ddl} of saved)ensure(ddl.startsWith('CREATE INDEX '+name+' ON public.contacts USING ')&&!ddl.includes(';'));
        fs.writeFileSync(idxFile,JSON.stringify(saved),{flag:'wx'});
    }
    const drop=async()=>{const all=await indexList();if(all.length){ensure(all.length===indexes.length);await p.query('DROP INDEX '+indexes.map(i=>'public.'+i).join(',')+' RESTRICT')}};
    await p.query('BEGIN');await drop();await p.query('ROLLBACK');
    await drop();
    const base=await space(p);console.log({base});
    ensure(base<345000000&&await space(b)<210000000);
    phase='split';
    await split(p,b,{
        async begin(){
            await p.query("ALTER SERVER tokko_horizontal_store OPTIONS (SET fetch_size '5000');ALTER SERVER tokko_profile_store OPTIONS (SET fetch_size '5000')");
        },
        async beforeStage(stage){
            ensure(stage.expected.contacts===Number(counts.contacts)&&stage.expected.campaign_recipients===Number(counts.queue)&&stage.expected.stopped===Number(counts.stopped)&&stage.expected.profiles===Number(z.counts[0].profiles));
            await gate();
            await b.query("INSERT INTO horizontal.routing_migrations(version) VALUES('20261229_003')");
            fs.writeFileSync(stageFile,JSON.stringify(stage),{flag:'wx'});
        },
        async precommit(){
            await p.query("ALTER SERVER tokko_horizontal_store OPTIONS (SET fetch_size '2000');ALTER SERVER tokko_profile_store OPTIONS (SET fetch_size '500')");
            await p.query("REVOKE ALL ON ALL TABLES IN SCHEMA horizontal FROM PUBLIC,anon,authenticated,service_role;REVOKE ALL ON ALL SEQUENCES IN SCHEMA horizontal FROM PUBLIC,anon,authenticated,service_role;REVOKE ALL ON ALL FUNCTIONS IN SCHEMA horizontal FROM PUBLIC,anon,authenticated,service_role;GRANT EXECUTE ON FUNCTION horizontal.assert_layout() TO service_role");
            ensure((await one(p,"SELECT NOT EXISTS(SELECT FROM pg_class c WHERE c.relnamespace='horizontal'::regnamespace AND c.relkind IN ('r','v') AND (has_table_privilege('anon',c.oid,'SELECT') OR has_table_privilege('authenticated',c.oid,'SELECT') OR has_table_privilege('service_role',c.oid,'SELECT'))) ok")).ok);
            await p.query("SET LOCAL ROLE service_role;SELECT id FROM public.contacts LIMIT 1;SELECT campaign_id FROM public.campaign_recipients LIMIT 1;RESET ROLE");
            await gate();ensure(await space(p)<480000000);
            await p.query("INSERT INTO horizontal.routing_migrations(version) VALUES('20261229_004')");
        }
    });
}
try{await run()}catch(e){
    console.error({phase,code:e.code||e.name,position:e.position,line:e.stack?.match(/cutover\.mjs:(\d+)/)?.[1],detail:e.message.match(/^(?:cannot change|must be owner|permission denied for|relation|column|function|role|syntax error|constraint|table|schema|type|index|canceling statement|could not obtain lock|could not connect)[a-zA-Z0-9_.,:() type" -]{0,120}/)?.[0]});process.exitCode=1;
}finally{for(const db of clients){await db.query('ROLLBACK').catch(()=>{});await db.end().catch(()=>{})}}
