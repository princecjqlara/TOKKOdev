// Synthetic PG17 only. No application env, provider calls or real scheduling.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { ownerCommands, upgradeInactiveOwner } from './owner-upgrade.mjs';
import { relations } from './move.mjs';
import { onlineSql } from './online-sql.mjs';
import { runCases } from './test-online-cases.mjs';
import { checkVolume } from './volume-fixture.mjs';

const sql=name=>readFileSync(new URL('../../database/horizontal/'+name+'.sql',import.meta.url),'utf8');
const split=name=>sql(name).split('-- COORDINATOR ONLY');
const loopback=ddl=>ddl.replaceAll("'host=db.loqtapnuzakkpadpdpqn.supabase.co','sslmode=verify-full'",
    "'host=127.0.0.1','port=55838'");
const prefix='synthetic_'+randomBytes(6).toString('hex');
const secret=randomBytes(32).toString('hex');
const config={host:'127.0.0.1',port:55838,ssl:false,user:'postgres',
    password:readFileSync(process.argv[2],'utf8').trim(),connectionTimeoutMillis:4000};
const clients=[];
async function connect(database){
    const db=new pg.Client({...config,database});
    await db.connect();
    clients.push(db);
    await db.query("SET statement_timeout='15s'; SET timezone='UTC'");
    return db;
}
const connectMain=()=>connect(prefix+'_primary'), connectPeer=()=>connect(prefix+'_db2');
const page='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', tag='bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const campaign='cccccccc-cccc-cccc-cccc-cccccccccccc', actor='dddddddd-dddd-dddd-dddd-dddddddddddd';
const admin=await connect('postgres');
const created=[];
let step='preflight';
try {
    const roles=['anon','authenticated','service_role','tokko_horizontal_link'];
    assert.equal((await admin.query(`SELECT FROM pg_roles WHERE rolname=ANY($1)
        UNION ALL SELECT FROM pg_database WHERE NOT datistemplate AND datname<>'postgres'
        UNION ALL SELECT WHERE current_setting('listen_addresses')<>'127.0.0.1'
            OR current_setting('server_version_num')::int/10000<>17`,[roles])).rowCount,0,
        'Use an empty loopback-only test cluster');
    for(const name of roles.slice(0,3)){
        await admin.query('CREATE ROLE '+name);
        created.push('ROLE '+name);
    }
    for(const name of [prefix+'_primary',prefix+'_db2']){
        await admin.query('CREATE DATABASE '+name);
        created.push('DATABASE '+name);
    }
    const main=await connectMain(),peer=await connectPeer();
    step='install owners';
    for(const db of [main,peer]){
        await db.query(['bootstrap','relations','store','queue'].map(sql).join('\n'));
        await db.query("SELECT set_config('tokko.horizontal_link_secret',$1,false)",[secret]);
    }
    await main.query(sql('coordinator')+sql('routing').split('-- AFTER LINK')[0]+ownerCommands());
    await main.query(`DELETE FROM horizontal.buckets WHERE bucket%2=1;
        UPDATE horizontal.owners SET epoch=2,node='db2' WHERE bucket%2=1;
        INSERT INTO horizontal.routing_migrations(version) VALUES('20261229_002'),('20261229_003'),('20261229_004')`);
    await peer.query(`CREATE SCHEMA tokko_store;
        CREATE TABLE tokko_store.identity AS SELECT 'db2' node,1 version,'loqtapnuzakkpadpdpqn' project;
        CREATE TABLE tokko_store.schema_migrations AS SELECT '20261228_006'::text version;
        CREATE TABLE horizontal.schema_migrations(version text PRIMARY KEY);
        INSERT INTO horizontal.schema_migrations VALUES('20261229_001')`);
    await peer.query('BEGIN;'+upgradeInactiveOwner()+'COMMIT;');
    await peer.query(`INSERT INTO horizontal.buckets SELECT b,2,true FROM generate_series(1,4095,2)b;
        CREATE TABLE horizontal.routing_migrations(version text PRIMARY KEY,installed_at timestamptz DEFAULT now());
        INSERT INTO horizontal.routing_migrations(version) VALUES('20261229_001'),('20261229_002'),('20261229_003')`);
    step='restricted foreign link';
    const [ownerLink,coordLink]=split('link');
    await peer.query(ownerLink.replace('ON DATABASE postgres','ON DATABASE '+prefix+'_db2'));
    created.unshift('ROLE tokko_horizontal_link');
    await main.query(`CREATE EXTENSION postgres_fdw; CREATE SCHEMA app_private;
        CREATE SERVER tokko_horizontal_store FOREIGN DATA WRAPPER postgres_fdw
        OPTIONS(host '127.0.0.1',port '55838',dbname '${prefix}_db2',updatable 'false',truncatable 'false',keep_connections 'false');
        CREATE USER MAPPING FOR CURRENT_USER SERVER tokko_horizontal_store OPTIONS(user 'tokko_horizontal_link',password '${secret}')`);
    await main.query(coordLink.slice(coordLink.indexOf('CREATE SCHEMA horizontal_peer')));
    step='shared parents, routes and dependencies';
    await main.query(`CREATE TABLE public.pages(id uuid PRIMARY KEY,campaign_delivery_owner uuid,
            campaign_delivery_lease_until timestamptz,campaign_delivery_cooldown_until timestamptz,
            messaging_auto_tag_lease_until timestamptz);
        CREATE TABLE public.campaigns(id uuid PRIMARY KEY,page_id uuid,status text,next_attempt_at timestamptz,
            is_loop boolean,loop_status text,recurrence text DEFAULT 'none',sent_count int DEFAULT 0,
            failed_count int DEFAULT 0,failure_counts jsonb DEFAULT '{}',updated_at timestamptz,last_error text);
        CREATE TABLE public.users(id uuid PRIMARY KEY);
        CREATE TABLE public.tags(id uuid PRIMARY KEY,page_id uuid,owner_type text,owner_id uuid);
        CREATE TABLE public.workflow_automations(id uuid PRIMARY KEY,page_id uuid);
        CREATE TABLE public.page_contact_imports(page_id uuid,lease_until timestamptz);
        CREATE TABLE public.page_sync_leases(page_id uuid,expires_at timestamptz);
        CREATE TABLE public.tokko_insight_settings(page_id uuid PRIMARY KEY,started_at timestamptz,returning_after_days int);
        CREATE FUNCTION public.record_tokko_inquiry_events(uuid,uuid,jsonb,boolean) RETURNS void LANGUAGE sql AS $$ SELECT $$;
        CREATE FUNCTION app_private.classify_delivery_failure(text) RETURNS text LANGUAGE sql AS $$ SELECT 'unknown'::text $$;
        INSERT INTO public.pages VALUES('${page}',gen_random_uuid(),now()-interval '1 hour',now()+interval '1 day');
        INSERT INTO public.campaigns(id,page_id,status,is_loop,loop_status,last_error)
            VALUES('${campaign}','${page}','draft',false,'stopped','Stopped manually.');
        INSERT INTO public.users VALUES('${actor}');
        INSERT INTO public.workflow_automations VALUES('${tag}','${page}');
        INSERT INTO public.tags VALUES('${tag}','${page}','page','${page}');
        ALTER TABLE horizontal.contacts ADD FOREIGN KEY(page_id) REFERENCES public.pages ON DELETE CASCADE;
        ALTER TABLE horizontal.contact_tags ADD FOREIGN KEY(tag_id) REFERENCES public.tags ON DELETE CASCADE;
        ALTER TABLE horizontal.contact_tags ADD FOREIGN KEY(created_by) REFERENCES public.users ON DELETE SET NULL;
        ALTER TABLE horizontal.workflow_automation_states ADD FOREIGN KEY(automation_id) REFERENCES public.workflow_automations ON DELETE CASCADE;
        ALTER TABLE horizontal.campaign_recipients ADD FOREIGN KEY(campaign_id) REFERENCES public.campaigns ON DELETE CASCADE;
        ALTER TABLE horizontal.campaign_delivery_failures ADD FOREIGN KEY(campaign_id) REFERENCES public.campaigns ON DELETE CASCADE;
        ALTER TABLE horizontal.outbound_message_events ADD FOREIGN KEY(actor_user_id) REFERENCES public.users ON DELETE SET NULL;
        ALTER TABLE horizontal.tokko_inquiry_events ADD FOREIGN KEY(actor_user_id) REFERENCES public.users ON DELETE SET NULL;`);
    await main.query(sql('compat')+sql('write-coordinator')+sql('recipient-coordinator')
        +split('claims')[1]+split('mutations')[1]+sql('insights-coordinator')+sql('parents'));
    await peer.query(split('page-count')[0]);
    await main.query(split('page-count')[1]);
    // Isolate the activity aggregate from unrelated legacy scheduler functions.
    const activity=sql('tag-activity');
    await main.query(activity.slice(activity.indexOf('CREATE FUNCTION horizontal.page_activity'),activity.indexOf('DO $update$'))
        +"INSERT INTO horizontal.routing_migrations(version) VALUES('20261229_006')");
    step='four-hour schedule, local Vault and HTTP capture';
    await main.query(`CREATE SCHEMA vault; CREATE SCHEMA net; CREATE SCHEMA cron;
        CREATE SCHEMA extensions; CREATE EXTENSION pgcrypto WITH SCHEMA extensions;
        CREATE TABLE vault.secrets(name text PRIMARY KEY,decrypted_secret text);
        INSERT INTO vault.secrets VALUES('tokko_vercel_worker_v1',repeat('a',64));
        CREATE VIEW vault.decrypted_secrets AS SELECT * FROM vault.secrets;
        CREATE TABLE net.requests(id bigserial,url text,headers jsonb,timeout_milliseconds int);
        CREATE FUNCTION net.http_get(url text,headers jsonb,timeout_milliseconds integer) RETURNS bigint
            LANGUAGE sql AS $$ INSERT INTO net.requests(url,headers,timeout_milliseconds) VALUES($1,$2,$3) RETURNING id $$;
        CREATE TABLE cron.job_run_details(jobid bigint,runid bigint,status text,start_time timestamptz,end_time timestamptz);
        CREATE TABLE app_private.database_maintenance_runs(started_at timestamptz,status text);
        CREATE TABLE cron.job(jobid bigserial,jobname text UNIQUE,schedule text,command text,active boolean DEFAULT true);
        CREATE FUNCTION cron.schedule(text,text,text) RETURNS bigint LANGUAGE sql AS $$
            INSERT INTO cron.job(jobname,schedule,command) VALUES($1,$2,$3) RETURNING jobid $$;
        CREATE FUNCTION cron.alter_job(job_id bigint,schedule text DEFAULT NULL,command text DEFAULT NULL,
            database text DEFAULT NULL,username text DEFAULT NULL,active boolean DEFAULT NULL)
            RETURNS void LANGUAGE sql AS $$ UPDATE cron.job j SET active=coalesce($6,j.active),
                schedule=coalesce($2,j.schedule),command=coalesce($3,j.command) WHERE j.jobid=$1 $$;`);
    await peer.query(split('capacity')[0]);
    await main.query(loopback(split('capacity')[1]));
    await main.query("UPDATE cron.job SET active=true WHERE jobname='tokko-owner-capacity'");
    await main.query(`CREATE TABLE app_private.database_maintenance_config(id int PRIMARY KEY,delete_batch_size int);
        INSERT INTO app_private.database_maintenance_config VALUES(1,50000);
        SELECT horizontal.record_capacity(200000000,180000000)`);
    await main.query('BEGIN;'+sql('owner-status')+'ROLLBACK;');
    assert.equal((await main.query('SELECT delete_batch_size n FROM app_private.database_maintenance_config')).rows[0].n,50000);
    await main.query('BEGIN;'+sql('owner-status')+'COMMIT;');
    assert.equal((await main.query('SELECT delete_batch_size n FROM app_private.database_maintenance_config')).rows[0].n,128);
    // The separate retention fixture covers the inquiry functions.
    await main.query("INSERT INTO horizontal.routing_migrations(version) VALUES('20261229_009')");
    assert.deepEqual((await main.query("SELECT public.tokko_capacity_status()->'balance' b")).rows[0].b,
        {primary:2048,db2:2048,scheduled:false,enabled:false,pending:false,outcome:'disabled'});
    step='full synthetic contacts, stopped draft, scheduled queue';
    const inputs=Array.from({length:100},(_,i)=>({page_id:page,psid:'synthetic-'+i,name:'Contact '+i,
        profile_pic:'https://example.invalid/avatar/'+i,best_contact_hours:[3,20],
        first_interaction_at:'2026-01-01T02:00:00.123456Z',last_inbound_at:'2026-01-02T02:00:00.123456Z',
        interaction_count:i+1,tokko_inquiry_origin_mid:'mid_'+i}));
    const upsert=async()=> (await main.query('SELECT public.tokko_horizontal_upsert_contacts($1,$2,false) items',
        [page,JSON.stringify(inputs)])).rows[0].items;
    await upsert();
    const {rows:contacts}=await main.query(`SELECT id contact_id,psid,bucket,owner_node node,epoch::int
        FROM horizontal.all_contacts ORDER BY bucket,psid`);
    assert.equal(contacts.length,100);
    const enqueue=async(items=contacts)=> (await main.query(
        "SELECT horizontal.route_recipients($1,NULL,$2,'enqueue') n",
        [campaign,JSON.stringify(items.map(({contact_id})=>({contact_id,scheduled_at:'2027-03-01T02:03:04.123456Z',
            next_scheduled_at:'2027-03-02T02:03:04.654321Z'})))])).rows[0].n;
    assert.equal(await enqueue(),100);
    assert.equal(await enqueue(),0);
    for(const db of [main,peer]){
        await db.query(`
            INSERT INTO horizontal.contact_tags(contact_id,tag_id,created_by)
                SELECT id,'${tag}','${actor}' FROM horizontal.contacts;
            INSERT INTO horizontal.workflow_automation_states(automation_id,contact_id,status,stopped_at,stopped_reason)
                SELECT '${tag}',id,'stopped',now(),'manual' FROM horizontal.contacts;
            INSERT INTO horizontal.outbound_message_events(page_id,contact_id,message_id,source_type,actor_user_id)
                SELECT page_id,id,'out-'||psid,'manual','${actor}' FROM horizontal.contacts;
            INSERT INTO horizontal.tokko_inquiry_events(id,page_id,contact_id,message_digest,
                kind,source,occurred_at,time_basis,returning_after_days,actor_user_id)
                SELECT 9007199254740993::bigint+interaction_count,page_id,id,sha256(psid::bytea),
                    'inbound','messenger',last_inbound_at,'provider',30,'${actor}' FROM horizontal.contacts;
            INSERT INTO horizontal.contact_interaction_hourly_stats(contact_id,page_id,hour_of_day,first_interaction_at,last_interaction_at)
                SELECT id,page_id,3,first_interaction_at,last_inbound_at FROM horizontal.contacts;
            INSERT INTO horizontal.campaign_delivery_failures(campaign_id,contact_id,error_message,attempt_count,diagnostic)
                SELECT '${campaign}',id,'prior failure',2,'{"kind":"rate_limited"}' FROM horizontal.contacts;`);
    }
    // Keep bigint, bytea and microsecond values in PostgreSQL's canonical text.
    // A normal resync advances updated_at. Compare that field separately before resync.
    const visible=async()=> (await main.query('SELECT '+[...relations,'pages','campaigns'].map(name=>{
        const schema=name==='contact_interaction_hourly_stats'?'app_private':'public';
        const body=name==='contacts'?"(to_jsonb(t)-'updated_at')":'to_jsonb(t)';
        return `(SELECT jsonb_agg(${body} ORDER BY ${body}::text COLLATE "C")::text FROM ${schema}.${name} t) AS ${name}`;
    }).join(', '))).rows[0];
    const before=await visible();
    for(const name of relations)assert.equal(JSON.parse(before[name]).length,100,name);
    const timestamps=async()=> (await main.query(
        'SELECT jsonb_object_agg(id,updated_at)::text AS times FROM public.contacts')).rows[0].times;
    let expectedTimes=await timestamps();
    const verify=async()=>{
        const after=await visible();
        for(const name of Object.keys(before))assert.equal(after[name],before[name],'changed '+name);
        assert.equal(await timestamps(),expectedTimes,'changed contact timestamps');
        const {rows:[counts]}=await main.query(`SELECT public.tokko_horizontal_page_count($1)::int AS total,
            count(DISTINCT psid)::int AS identities,count(DISTINCT id)::int AS ids FROM public.contacts`,[page]);
        assert.deepEqual(counts,{total:100,identities:100,ids:100});
    };
    const sync=async()=>{
        await verify();
        const rows=await upsert();
        assert.deepEqual(rows.map(x=>[x.psid,x.id]).sort(),contacts.map(x=>[x.psid,x.contact_id]).sort());
        expectedTimes=await timestamps();
        await verify();
    };
    step='migration rollback and installation';
    await main.query('ALTER TABLE horizontal.tokko_inquiry_events ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY');
    for(const [db,node] of [[peer,'db2'],[main,'primary']]){
        // Inject only the meter on this disposable pair. Exercise the exact
        // production threshold and scheduler with no forced move interface.
        if(node==='primary')await main.query(`CREATE TABLE horizontal.fake_size(n bigint);
            INSERT INTO horizontal.fake_size VALUES(350000000)`);
        const ddl=loopback(onlineSql(node)).replaceAll('pg_database_size(current_database())',
            '(SELECT n FROM horizontal.fake_size)');
        await db.query('BEGIN;'+ddl+'\nROLLBACK;');
        await db.query('BEGIN;'+ddl+'\nCOMMIT;');
    }
    const meter=split('capacity')[1];
    await main.query(meter.slice(meter.indexOf('CREATE FUNCTION horizontal.check_capacity'),
        meter.indexOf('-- A stale')).replace('CREATE FUNCTION','CREATE OR REPLACE FUNCTION')
        .replace('pg_database_size(current_database())','(SELECT n FROM horizontal.fake_size)'));
    await peer.query(`CREATE TABLE horizontal.fake_size(n bigint);
        INSERT INTO horizontal.fake_size VALUES(299999999);
        CREATE OR REPLACE VIEW horizontal.storage_meter AS SELECT n AS bytes FROM horizontal.fake_size`);
    await verify();
    step='concurrent owner pins';
    const watcher=await connectMain();
    const tryLock=slot=>watcher.query('SELECT FROM horizontal.owners WHERE bucket=$1 FOR UPDATE NOWAIT',[slot]);
    for(const node of ['primary','db2']){
        const c=contacts.find(x=>x.node===node);
        const different=contacts.find(x=>x.node===node&&x.bucket!==c.bucket);
        for(const apply of [
            ()=>enqueue([c]),
            ()=>main.query("SELECT public.tokko_horizontal_upsert_children('contact_tags',$1,false)",
                [JSON.stringify([{contact_id:c.contact_id,tag_id:tag,created_by:actor}])])
        ]){
            await main.query('BEGIN');
            try {
                await apply();
                await assert.rejects(tryLock(c.bucket),{code:'55P03'});
                assert.equal((await tryLock(different.bucket)).rowCount,1);
            } finally { await main.query('ROLLBACK'); }
            assert.equal((await tryLock(c.bucket)).rowCount,1);
        }
    }
    step='online transfers';
    await runCases({main,peer,connectMain,connectPeer,page,campaign,tag,actor,sync,enqueue,contacts,verify,sql,split});
    if(process.argv.includes('--volume')){
        step='online volume and resync';
        await checkVolume(main,peer,watcher,true);
    }
} catch(e) {
    console.error('Failed',step,e.code||e.name,e.position,e.message.replaceAll(secret,'[redacted]').slice(0,300),
        e.where?.split('\n').filter(x=>x.includes('function ')).slice(-4),
        e.stack?.split('\n').filter(x=>x.includes('test-online')).slice(-4));
    process.exitCode=1;
} finally {
    await Promise.all(clients.slice(1).map(db=>db.end()));
    await admin.query("SET statement_timeout='180s'");
    for(const name of created.reverse())await admin.query('DROP '+name);
    await admin.end();
}
