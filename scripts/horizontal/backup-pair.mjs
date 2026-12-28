// Run only from the maintained Windows checkout. Dump application data directly
// to authenticated ciphertext. The local recovery key stays bound to the user.
import fs from 'node:fs';
import path from 'node:path';
import {spawn,execFileSync} from 'node:child_process';
import {createCipheriv,createDecipheriv,randomBytes,createHash} from 'node:crypto';
import {pipeline} from 'node:stream/promises';
import {Writable} from 'node:stream';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {validateUsageAuditTarget} from '../audit-database-usage.mjs';
import pg from 'pg';

const root=path.resolve('.vercel/private-backups');
export const bin=path.resolve('outputs/horizontal-pg/client/pgsql/bin');
const keyPath=dir=>path.join(dir,'key.dpapi');
const ensure=ok=>{if(!ok)throw Error('check');};
const targets=['ucirfbweulbvjxmvtiox','loqtapnuzakkpadpdpqn'];
const ca=path.resolve('.vercel/tokko-shard-prod-ca-2021.crt');
const schemas=[['public','app_private','tokko_operator','horizontal','horizontal_peer'],['public','tokko_store','horizontal']];
const minimumEnv={SystemRoot:process.env.SystemRoot,PATH:process.env.PATH,TEMP:process.env.TEMP,TMP:process.env.TMP,APPDATA:process.env.APPDATA,USERPROFILE:process.env.USERPROFILE};
function getKey(dir,write=false){
    const cmd='$ErrorActionPreference="Stop";Add-Type -AssemblyName System.Security;'+
        (write?'$b=New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [IO.File]::WriteAllBytes($env:KEY_FILE,[Security.Cryptography.ProtectedData]::Protect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser));':
        '$b=[Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($env:KEY_FILE),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);')+
        '[Convert]::ToBase64String($b)';
    return Buffer.from(execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',cmd],
        {windowsHide:true,env:{...minimumEnv,KEY_FILE:keyPath(dir)},encoding:'utf8'}).trim(),'base64');
}
export function openArchive(dir,item){
    ensure(path.dirname(path.resolve(dir))===root&&/^pair-\d+$/.test(path.basename(dir))&&
        ['primary','db2','primary-meta','db2-meta'].includes(item.name));
    const decrypt=createDecipheriv('aes-256-gcm',getKey(dir),Buffer.from(item.iv,'hex'));
    decrypt.setAAD(Buffer.from(item.name));
    decrypt.setAuthTag(Buffer.from(item.tag,'hex'));
    return [fs.createReadStream(path.join(dir,item.name+'.aes')),decrypt];
}
async function save(dir,key,name,input){
    const iv=randomBytes(12);
    const cipher=createCipheriv('aes-256-gcm',key,iv);
    cipher.setAAD(Buffer.from(name));
    const hash=createHash('sha256');
    let bytes=0;
    await pipeline(input,async function*(source){
        for await(const data of source){hash.update(data);bytes+=data.length;yield data;}
    },cipher,fs.createWriteStream(path.join(dir,name+'.aes'),{flags:'wx',mode:0o600}));
    ensure(bytes>0);
    return {name,bytes,sha256:hash.digest('hex'),iv:iv.toString('hex'),tag:cipher.getAuthTag().toString('hex')};
}
export async function authenticate(dir,item){
    const hash=createHash('sha256');
    await pipeline(...openArchive(dir,item),new Writable({write(data,_,done){hash.update(data);done();}}));
    ensure(hash.digest('hex')===item.sha256);
}
async function snapshot(i,dir,key){
    const ref=targets[i],name=i?'db2':'primary';
    const uri=i?process.env.TOKKO_DB2_DATABASE_POOLER_URL_5432:
        validateUsageAuditTarget({...process.env,DATABASE_POOLER_URL_6543:null},ref).connectionString;
    const u=new URL(uri);
    ensure(u.username==='postgres.'+ref&&u.protocol==='postgresql:'&&u.port==='5432'&&
        u.hostname.endsWith('.pooler.supabase.com')&&u.pathname==='/postgres'&&!u.search&&!u.hash);
    const db=new pg.Client({connectionString:uri,ssl:{ca:fs.readFileSync(ca,'utf8'),rejectUnauthorized:true},connectionTimeoutMillis:16000});
    db.on('error',()=>{});
    let child;
    try{
        await db.connect();
        await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL lock_timeout='1s'; SET LOCAL idle_in_transaction_session_timeout='15min'");
        const query=async sql=>(await db.query(sql)).rows;
        const [state]=await query(i?
            "SELECT (SELECT max(version) FROM tokko_store.schema_migrations) v,(SELECT max(version) FROM horizontal.schema_migrations) owner FROM tokko_store.identity WHERE node='db2' AND project='loqtapnuzakkpadpdpqn'":
            "SELECT (SELECT max(version) FROM app_private.schema_migrations) v FROM app_private.shard_registry WHERE node='db2' AND project='loqtapnuzakkpadpdpqn'");
        ensure(i?state?.v==='20261228_006'&&state.owner==='20261229_002':state?.v==='20261228_005');
        const [snapshot]=await query("SELECT pg_export_snapshot() token,now() at_utc");
        const metadata={state,at:snapshot.at_utc,
            routing:await query("SELECT * FROM horizontal.routing_migrations ORDER BY version"),
            servers:await query("SELECT srvname,srvoptions,srvacl FROM pg_foreign_server WHERE srvname LIKE 'tokko%'"),
            mappings:await query("SELECT srvname,usename,umoptions FROM pg_user_mappings WHERE srvname LIKE 'tokko%'"),
            roles:await query("SELECT rolname,rolconfig,rolcanlogin,rolconnlimit FROM pg_roles WHERE rolname LIKE 'tokko%'"),
            jobs:(await query("SELECT to_regclass('cron.job') job"))[0].job?await query("SELECT * FROM cron.job"):[],
            counts:await query(i?"SELECT (SELECT count(*) FROM horizontal.contacts) owned,(SELECT count(*) FROM tokko_store.contact_profiles) profiles":
                "SELECT (SELECT count(*) FROM public.contacts) contacts,(SELECT count(*) FROM public.campaign_recipients) queue,(SELECT count(*) FROM public.campaign_recipients r JOIN public.campaigns a ON a.id=r.campaign_id WHERE a.last_error LIKE 'Stopped manually.%') stopped")};
        const control=await save(dir,key,name+'-meta',[Buffer.from(JSON.stringify(metadata))]);
        child=spawn(path.join(bin,'pg_dump.exe'),['--no-password','--format=custom','--compress=3','--lock-wait-timeout=1500',
            '--snapshot='+snapshot.token,...schemas[i].map(s=>'--schema='+s)],{windowsHide:true,
            env:{...minimumEnv,PGHOST:u.hostname,PGPORT:'5432',PGDATABASE:'postgres',PGUSER:u.username,
                PGPASSWORD:decodeURIComponent(u.password),PGSSLMODE:'verify-full',PGSSLROOTCERT:ca,PGCONNECT_TIMEOUT:'20'},
            stdio:['ignore','pipe','pipe']});
        let reason='dump';
        child.stderr.on('data',data=>{
            const message=data.toString();
            for(const match of ['certificate','authentication failed','permission denied','not available','timeout','invalid snapshot','aborted','server version','connection','closed','unsupported','syntax error']){
                if(message.includes(match))reason=match;
            }
        });
        const [[exit],archive]=await Promise.all([once(child,'close'),save(dir,key,name,child.stdout)]);
        if(exit!==0){console.log({name,exit,reason});throw Error('dump');}
        return [archive,control];
    }finally{
        if(child&&child.exitCode===null)child.kill();
        await db.query('ROLLBACK').catch(()=>{});
        await db.end().catch(()=>{});
    }
}
async function main(){
    const dir=path.join(root,'pair-'+Date.now());
    fs.mkdirSync(dir,{mode:0o700});
    const key=getKey(dir,true);
    const results=await Promise.allSettled([snapshot(0,dir,key),snapshot(1,dir,key)]);
    for(const r of results)if(r.status==='rejected')throw r.reason;
    const items=results.flatMap(r=>r.value);
    for(const item of items)await authenticate(dir,item);
    fs.writeFileSync(path.join(dir,'manifest.json'),JSON.stringify(items),{mode:0o600,flag:'wx'});
    console.log({backup:path.basename(dir),verified:items.length,bytes:items.reduce((n,x)=>n+x.bytes,0)});
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))
    main().catch(e=>{console.error('Backup failed',e.code||e.name,e.stack?.match(/backup-pair\.mjs:(\d+)/)?.[1]);process.exitCode=1;});
