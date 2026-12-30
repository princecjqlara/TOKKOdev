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
import {setTimeout as wait} from 'node:timers/promises';
import {createHmac} from 'node:crypto';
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
        ['primary','db2','primary-meta','db2-meta','storage'].includes(item.name));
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
    },cipher,fs.createWriteStream(path.join(dir,name+'.part'),{flags:'wx',mode:0o600,flush:true}));
    fs.renameSync(path.join(dir,name+'.part'),path.join(dir,name+'.aes'));
    return {name,bytes,sha256:hash.digest('hex'),iv:iv.toString('hex'),tag:cipher.getAuthTag().toString('hex')};
}
export async function authenticate(dir,item){
    const hash=createHash('sha256');
    let bytes=0;
    await pipeline(...openArchive(dir,item),new Writable({write(data,_,done){hash.update(data);bytes+=data.length;done();}}));
    ensure(bytes===item.bytes);
    ensure(hash.digest('hex')===item.sha256);
}

// Direct, pinned backend sessions. Never let a URL override certificate settings.
export function endpoint(i){
    const u=new URL(process.env[(i?'TOKKO_DB2_':'')+'DATABASE_URL']);
    ensure(u.hostname==='db.'+targets[i]+'.supabase.co'&&u.username==='postgres'&&
        u.protocol==='postgresql:'&&u.port==='5432'&&u.pathname==='/postgres'&&!u.search&&!u.hash);
    return u;
}
export async function connect(i){
    const db=new pg.Client({connectionString:endpoint(i).href,ssl:{ca:fs.readFileSync(ca,'utf8'),rejectUnauthorized:true},
        keepAlive:true,keepAliveInitialDelayMillis:10000,connectionTimeoutMillis:15000,query_timeout:30000,
        application_name:'tokko_pair'});
    db.on('error',()=>{db.lost=true;});
    try{
        await db.connect();
        const {rows:[row]}=await db.query("SELECT ssl,current_setting('server_version_num')::int/10000 major FROM pg_stat_ssl WHERE pid=pg_backend_pid()");
        ensure(row.ssl&&row.major===17);
        return db;
    }catch(e){await db.end().catch(()=>{});throw e;}
}
async function coordinate([main,peer,observer]){
    // DB2 cannot have any assigned XIDs in flight or advance its snapshot
    // across the coordinator snapshot. Reject in-flight primary writers too.
    for(const db of [peer,main]){
        await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL lock_timeout='1s'; SET LOCAL idle_in_transaction_session_timeout='20min'");
    }
    const select="SELECT pg_current_snapshot()::text horizon,clock_timestamp() at_utc";
    const take=async db=>(await db.query(select+",pg_export_snapshot() token")).rows[0];
    const b=await take(peer),a=await take(main);
    const after=(await observer.query(select)).rows[0];
    if(![a,b].every(v=>/^(\d+):\1:$/.test(v.horizon))||b.horizon!==after.horizon)
        throw Object.assign(Error(),{code:'BUSY'});
    return [a,b];
}
export async function catalogue(db,i){
    const {rows}=await db.query(`SELECT format('%I.%I',schemaname,tablename) rel FROM pg_tables
        WHERE schemaname=ANY($1) ORDER BY 1`,[schemas[i]]);
    return (await db.query(rows.map(({rel})=>{
        ensure(/^[a-z_0-9]+\.[a-z_0-9]+$/.test(rel));
        return "SELECT '"+rel+"' rel,count(*) n FROM "+rel;
    }).join(' UNION ALL ')+' ORDER BY 1')).rows;
}
async function metadata(db,i,snap){
    const query=async sql=>(await db.query(sql)).rows;
    const [state]=await query(i?
        "SELECT (SELECT max(version) FROM tokko_store.schema_migrations) v,(SELECT max(version) FROM horizontal.schema_migrations) owner FROM tokko_store.identity WHERE node='db2' AND project='loqtapnuzakkpadpdpqn'":
        "SELECT (SELECT max(version) FROM app_private.schema_migrations) v FROM app_private.shard_registry WHERE node='db2' AND project='loqtapnuzakkpadpdpqn'");
    ensure(i?state?.v==='20261228_006'&&state.owner==='20261229_002':['20261228_005','20261230_003','20261230_004'].includes(state?.v));
    const routing=await query("SELECT * FROM horizontal.routing_migrations ORDER BY version");
    ensure(routing.length>0);
    const control=i?'horizontal.online_journal':'horizontal.online_control';
    if((await query("SELECT to_regclass('"+control+"') rel"))[0].rel){
        const flag=i?'ticket IS NULL':'NOT pending';
        ensure((await query('SELECT '+flag+' idle FROM '+control+' WHERE singleton'))[0]?.idle);
    }
    ensure(!(await query("SELECT FROM pg_largeobject_metadata UNION ALL SELECT FROM auth.users LIMIT 1")).length);
    return {state,routing,at:snap.at_utc,horizon:snap.horizon,
        counts:await catalogue(db,i),
        extensions:await query("SELECT extname,extversion,extnamespace::regnamespace FROM pg_extension"),
        servers:await query("SELECT srvname,srvoptions,srvacl,srvowner::regrole FROM pg_foreign_server"),
        mappings:await query("SELECT srvname,usename,umoptions FROM pg_user_mappings"),
        roles:await query("SELECT rolname,rolconfig,rolcanlogin,rolconnlimit FROM pg_roles WHERE rolname LIKE 'tokko%'"),
        grants:await query("SELECT roleid::regrole,member::regrole,admin_option FROM pg_auth_members WHERE member::regrole::text LIKE 'tokko%'"),
        vault:await query("SELECT id,name,description,decrypted_secret FROM vault.decrypted_secrets"),
        jobs:i?[]:await query("SELECT * FROM cron.job"),
        buckets:await query("SELECT * FROM storage.buckets"),
        objects:await query("SELECT * FROM storage.objects ORDER BY id"),
        policies:await query("SELECT * FROM pg_policies WHERE schemaname='storage'")};
}
async function storage(dir,key,objects){
    const base='https://'+targets[0]+'.supabase.co';
    ensure(process.env.SUPABASE_URL===base);
    const token=process.env.SUPABASE_SERVICE_ROLE_KEY;
    async function* blobs(){
        for(const o of objects){
            const parts=[o.bucket_id,...o.name.split('/')];
            ensure(parts.every(p=>p&&p!=='.'&&p!=='..'));
            const r=await fetch(base+'/storage/v1/object/authenticated/'+parts.map(encodeURIComponent).join('/'),
                {headers:{apikey:token,Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(30000)});
            ensure(r.ok);
            const data=Buffer.from(await r.arrayBuffer());
            ensure(data.length===Number(o.metadata.size));
            const etag=o.metadata.eTag?.replaceAll('"','');
            ensure(etag&&((r.headers.get('etag')||'').replaceAll('"','')===etag||
                createHash('md5').update(data).digest('hex')===etag));
            yield data;
        }
    }
    return save(dir,key,'storage',blobs());
}
const reasons=['certificate','authentication failed','permission denied','not available','timeout','invalid snapshot',
    'aborted','server version','closed','unsupported','syntax error','ssl error','end of file','broken pipe',
    'canceling statement','unexpected eof','out of memory','could not receive','reset','connection'];
async function dump(i,dir,key,snapshot){
    const u=endpoint(i),name=i?'db2':'primary',t=Date.now();
    const child=spawn(path.join(bin,'pg_dump.exe'),['--no-password','--format=custom','--compress=3','--lock-wait-timeout=1500',
        '--verbose','--snapshot='+snapshot.token,...schemas[i].map(s=>'--schema='+s)],{windowsHide:true,
        env:{...minimumEnv,PGHOST:u.hostname,PGPORT:'5432',PGDATABASE:'postgres',PGUSER:u.username,
            PGPASSWORD:decodeURIComponent(u.password),PGSSLMODE:'verify-full',PGSSLROOTCERT:ca,PGCONNECT_TIMEOUT:'25',
            PGAPPNAME:'tokko_dump',PGKEEPALIVES:'1',PGKEEPALIVESIDLE:'10',PGKEEPALIVESINTERVAL:'5',PGKEEPALIVESCOUNT:'4'},
        stdio:['ignore','pipe','pipe']});
    let reason,phase='connect';
    child.stderr.on('data',data=>{
        const msg=data.toString().toLowerCase();
        if(msg.includes('dumping contents'))phase='copy';
        else if(phase==='connect'&&msg.includes('reading'))phase='catalog';
        if(msg.includes('error:'))reason??=reasons.find(x=>msg.includes(x))||'dump';
    });
    const stop=()=>{if(child.exitCode===null)child.kill();};
    process.once('exit',stop);
    const progress=setInterval(()=>console.log({name,phase,seconds:Math.round((Date.now()-t)/1000),
        bytes:child.stdout.bytesRead}),30000);
    const timeout=setTimeout(()=>{reason='deadline';child.kill()},360000);
    const closed=once(child,'close');
    try{
        const [[exit],archive]=await Promise.all([closed,save(dir,key,name,child.stdout)]);
        console.log({name,phase,exit,reason,bytes:archive.bytes,ms:Date.now()-t});
        if(exit!==0||reason||!archive.bytes)throw Error('dump');
        return archive;
    }finally{
        clearTimeout(timeout);clearInterval(progress);process.off('exit',stop);
        if(child.exitCode===null)child.kill();
        await closed.catch(()=>{});
    }
}

export function readManifest(dir){
    const m=JSON.parse(fs.readFileSync(path.join(dir,'manifest.json')));
    if(Array.isArray(m))return m; // Historical, pre-routing restoration only.
    const {mac,...body}=m;
    ensure(body.version===2&&mac===createHmac('sha256',getKey(dir)).update(JSON.stringify(body)).digest('hex'));
    ensure(body.items.map(i=>i.name).sort().join(',')==='db2,db2-meta,primary,primary-meta,storage');
    return body.items;
}
async function retry(label,fn,limit=3){
    for(let n=1;;n++){
        try{return await fn();}
        catch(e){
            console.error({label,attempt:n,code:e.code||e.name,line:e.stack?.match(/backup-pair\.mjs:(\d+)/)?.[1]});
            if(n>=limit||e.message==='check'||e.code==='ENOSPC')throw e;
            await wait(1200*2**(n-1)+Math.random()*1000);
        }
    }
}
async function capture(){
    const dbs=[],dir=path.join(root,'pair-'+Date.now());
    fs.mkdirSync(dir,{mode:0o700});
    const key=getKey(dir,true),items=[];
    let stage='connect';
    try{
        for(const i of [0,1,1])dbs.push(await connect(i));
        stage='snapshot';
        const snaps=await coordinate(dbs);
        await dbs.pop().end();
        console.log({stage,skewMs:snaps[0].at_utc-snaps[1].at_utc});
        for(const i of [0,1]){
            const name=i?'db2':'primary';
            stage=name+' metadata';
            const meta=await metadata(dbs[i],i,snaps[i]);
            ensure(!i||!meta.objects.length);
            items.push(await save(dir,key,name+'-meta',[Buffer.from(JSON.stringify(meta))]));
            console.log({name,tables:meta.counts.length,objects:meta.objects.length});
            stage=name+' archive';
            items.push(await retry(name,async()=>{
                if(dbs[i].lost)throw Error('check');
                await dbs[i].query('SELECT 1');
                for(const ext of ['part','aes'])fs.rmSync(path.join(dir,name+'.'+ext),{force:true});
                return dump(i,dir,key,snaps[i]);
            }));
            await dbs[i].query('ROLLBACK');
            if(!i){
                stage='storage';
                items.push(await retry(stage,async()=>{
                    fs.rmSync(path.join(dir,'storage.part'),{force:true});
                    return storage(dir,key,meta.objects);
                }));
            }
        }
        stage='verify';
        for(const item of items)await authenticate(dir,item);
        const body={version:2,targets,created:new Date(),items};
        const mac=createHmac('sha256',getKey(dir)).update(JSON.stringify(body)).digest('hex');
        fs.writeFileSync(path.join(dir,'manifest.part'),JSON.stringify({...body,mac}),{flag:'wx',flush:true});
        fs.renameSync(path.join(dir,'manifest.part'),path.join(dir,'manifest.json'));
        console.log({backup:path.basename(dir),verified:readManifest(dir).length,bytes:items.reduce((n,x)=>n+x.bytes,0)});
    }catch(e){console.error({stage});throw e;}
    finally{key.fill(0);await Promise.all(dbs.map(db=>db.end().catch(()=>{})))}
}
async function main(){
    ensure(process.platform==='win32'&&fs.existsSync(path.join(bin,'pg_dump.exe')));
    const disk=fs.statfsSync(root);
    ensure(disk.bavail*disk.bsize>1e9);
    // Kernel releases this exclusive loopback bind even on an interrupted run.
    const lock=(await import('node:net')).createServer(s=>s.destroy());
    lock.listen({host:'127.0.0.1',port:55841,exclusive:true});
    await once(lock,'listening');
    try{await retry('pair',capture);}
    finally{lock.close();}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))
    main().catch(e=>{console.error('Backup failed',e.code||e.name);process.exitCode=1;});
