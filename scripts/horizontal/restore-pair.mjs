// Only for an isolated SCRAM cluster on 127.0.0.1. No network worker extensions,
// live user mappings, jobs, or provider calls. Keep the cluster ACL private.
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {pipeline} from 'node:stream/promises';
import pg from 'pg';
import {openArchive,authenticate,bin,catalogue,readManifest} from './backup-pair.mjs';

const ensure=ok=>{if(!ok)throw Error('guard')};
let phase='directory';
const clients=[];
async function restore(){
    const id=process.argv[2];
    ensure(/^pair-\d+$/.test(id));
    const dir=path.resolve('.vercel/private-backups',id),log=path.join(dir,'rehearsal');
    const manifest=readManifest(dir);
    const routed=manifest.length===5;
    ensure(routed||manifest.length===4);
    const password=fs.readFileSync(path.join(log,'local.pw'),'utf8').trim();
    ensure(/^[a-f0-9]{64}$/.test(password));
    const connect=async database=>{
        const db=new pg.Client({host:'127.0.0.1',port:55839,database,user:'postgres',ssl:false,password});
        db.on('error',()=>{});
        await db.connect();
        clients.push(db);
        const {rows:[local]}=await db.query("SELECT current_setting('data_directory') data,inet_server_port() port,current_setting('listen_addresses') host");
        ensure(path.resolve(local.data)===path.join(log,'cluster')&&local.port===55839&&local.host==='127.0.0.1');
        return db;
    };
    phase='authenticate backups';
    for(const item of manifest)await authenticate(dir,item);
    const admin=await connect('postgres');
    const tag='pair_'+Date.now();
    for(const role of ['anon','authenticated','service_role','supabase_admin','authenticator','tokko_horizontal_link','tokko_profile_link','dashboard_user','supabase_auth_admin','supabase_storage_admin'])
        await admin.query("DO $$ BEGIN IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='"+role+"') THEN CREATE ROLE "+role+" NOLOGIN; END IF; END $$");
    const owners={};
    for(const name of ['db2','primary']){
        phase=name+' create';
        const database=tag+'_'+name;
        await admin.query("CREATE DATABASE "+database);
        const db=await connect(database);
        owners[name]=db;
        await db.query(`DROP SCHEMA public RESTRICT;
            CREATE SCHEMA extensions;
            CREATE EXTENSION pgcrypto WITH SCHEMA extensions;
            CREATE EXTENSION "uuid-ossp" WITH SCHEMA extensions;
            CREATE EXTENSION pg_trgm WITH SCHEMA extensions;
            CREATE EXTENSION postgres_fdw WITH SCHEMA extensions;
            CREATE SCHEMA cron;
            CREATE TABLE cron.job(jobid bigint,jobname text,active boolean,command text,schedule text);
            CREATE TABLE cron.job_run_details(jobid bigint,runid bigint,status text,start_time timestamptz,end_time timestamptz);
            CREATE SCHEMA net; CREATE SCHEMA vault;
            ALTER DATABASE ${database} SET search_path=public,extensions;`);
        if(name==='primary'){
            for(const srv of ['tokko_horizontal_store','tokko_profile_store']){
                await db.query("CREATE SERVER "+srv+" FOREIGN DATA WRAPPER postgres_fdw OPTIONS(host '127.0.0.1',port '55839',dbname '"+tag+"_db2',fetch_size '500',updatable 'false',truncatable 'false',keep_connections 'false')");
                await db.query("CREATE USER MAPPING FOR CURRENT_USER SERVER "+srv+" OPTIONS(user 'postgres',password '"+password+"')");
            }
        }
        phase=name+' restore';
        const item=manifest.find(r=>r.name===name);
        const child=spawn(path.join(bin,'pg_restore.exe'),['--single-transaction','--no-owner',...(routed?[]:['--no-privileges']),'--no-publications','--no-subscriptions','--no-password','--dbname='+database],{
            env:{SystemRoot:process.env.SystemRoot,PATH:process.env.PATH,PGUSER:'postgres',PGHOST:'127.0.0.1',PGPORT:'55839',PGPASSWORD:password,PGSSLMODE:'disable'},
            windowsHide:true,stdio:['pipe','ignore','pipe']});
        const errors=[];
        child.stderr.on('data',d=>{
            for(const m of d.toString().matchAll(/(?:ERROR: +|pg_restore: error: )([^\n]+)/g)){
                const safe=m[1].match(/(?:schema|function|table|relation|type|extension|role|language|operator class|foreign-data wrapper|server) ["a-zA-Z_0-9\.() -]{1,100}(?:does not exist|already exists)/);
                errors.push(safe?.[0]||'restore error');
            }
        });
        let failure;
        const [[status]]=await Promise.all([once(child,'close'),pipeline(...openArchive(dir,item),child.stdin).catch(e=>{failure=e;})]);
        if(status!==0){console.error({status,errors:errors.slice(0,4)});throw Error('restore');}
        if(failure)throw failure;
        phase=name+' counts';
        const [input,dec]=openArchive(dir,manifest.find(r=>r.name===name+'-meta'));
        const parts=[];
        for await(const b of input.pipe(dec))parts.push(b);
        const meta=JSON.parse(Buffer.concat(parts).toString('utf8'));
        if(routed){
            const counts=await catalogue(db,Number(name==='db2'));
            ensure(JSON.stringify(counts)===JSON.stringify(meta.counts));
            ensure(!meta.objects.length||meta.objects.reduce((n,o)=>n+Number(o.metadata.size),0)===manifest.find(x=>x.name==='storage').bytes);
            ensure((await db.query("SELECT max(version) v FROM horizontal.routing_migrations")).rows[0].v===meta.routing.at(-1).version);
            console.log({name,verifiedTables:counts.length,objects:meta.objects.length,scheduledDefinitions:meta.jobs.length});
            continue;
        }
        const [expected]=meta.counts;
        const {rows:[actual]}=await db.query(name==='primary'?
            "SELECT (SELECT count(*) FROM public.contacts) contacts,(SELECT count(*) FROM public.campaign_recipients) queue,(SELECT count(*) FROM public.campaign_recipients r JOIN public.campaigns c ON c.id=r.campaign_id WHERE c.last_error LIKE 'Stopped manually.%') stopped":
            "SELECT (SELECT count(*) FROM horizontal.contacts) owned,(SELECT count(*) FROM tokko_store.contact_profiles) profiles");
        ensure(JSON.stringify(actual)===JSON.stringify(expected));
        console.log({name,actual});
    }
    if(routed){
        phase='routed layout';
        const {rows:[health]}=await owners.primary.query("SELECT horizontal.assert_layout() ok,(SELECT count(*) FROM public.contacts) people,(SELECT count(*) FROM public.campaign_recipients) memberships");
        ensure(health.ok);
        fs.writeFileSync(path.join(log,'verified-'+tag+'.json'),JSON.stringify({tag,health}),{flag:'wx'});
        console.log({restored:true,tag,health});
        return;
    }
    phase='paired profile reconciliation';
    const {rows:[health]}=await owners.primary.query(`SELECT count(*)::int expected,count(r.version)::int found
        FROM public.contacts c LEFT JOIN tokko_operator.remote_profiles r
            ON r.version=c.profile_version AND r.contact_id=c.id AND r.page_id=c.page_id AND r.psid=c.psid
        WHERE c.profile_version IS NOT NULL`);
    ensure(health.expected===health.found);
    fs.writeFileSync(path.join(log,'verified-'+tag+'.json'),JSON.stringify({tag,health}),{flag:'wx'});
    console.log({restored:true,tag,profileReferences:health.found});
}
try{await restore()}catch(e){console.error({phase,code:e.code||e.name});process.exitCode=1;}
finally{await Promise.all(clients.map(client=>client.end().catch(()=>{})))}
