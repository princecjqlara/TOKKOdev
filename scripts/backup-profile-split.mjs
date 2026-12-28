// Windows operator only. The key is bound to the current Windows account.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createCipheriv,createDecipheriv,randomBytes,createHash} from 'node:crypto';
import {pipeline} from 'node:stream/promises';
import {createGzip,createGunzip} from 'node:zlib';
import pg from 'pg';
import {validateUsageAuditTarget} from './audit-database-usage.mjs';

const primary='ucirfbweulbvjxmvtiox', secondary='loqtapnuzakkpadpdpqn';
const dir=path.resolve('.vercel/private-backups','profiles-'+Date.now());
function key(protect) {
    const code='Add-Type -AssemblyName System.Security; $ErrorActionPreference="Stop"; '+
        (protect ? '$b=New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [IO.File]::WriteAllBytes($env:BACKUP_KEY_FILE,[Security.Cryptography.ProtectedData]::Protect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)); ' :
            '$b=[Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($env:BACKUP_KEY_FILE),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); ')+
        '[Convert]::ToBase64String($b)';
    return Buffer.from(execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',code],
        {windowsHide:true,env:{...process.env,BACKUP_KEY_FILE:path.join(dir,'key.dpapi')},encoding:'utf8'}).trim(),'base64');
}
async function save(client,table,k) {
    const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',k,iv);
    cipher.setAAD(Buffer.from(table));
    const hash=createHash('sha256');
    let count=0;
    const file=path.join(dir,table+'.jsonl.gz.aes');
    await client.query('DECLARE snapshot_rows NO SCROLL CURSOR FOR SELECT row_to_json(t)::text AS line FROM '+table+' t');
    async function* read() {
        for (;;) {
            const {rows}=await client.query('FETCH FORWARD 3000 FROM snapshot_rows');
            if (!rows.length) break;
            const chunk=Buffer.from(rows.map(x=>x.line).join('\n')+'\n');
            count+=rows.length;
            hash.update(chunk);
            yield chunk;
        }
    }
    await pipeline(read(),createGzip({level:3}),cipher,fs.createWriteStream(file,{flags:'wx'}));
    await client.query('CLOSE snapshot_rows');
    if (Number((await client.query('SELECT count(*) FROM '+table)).rows[0].count)!==count) throw Error();
    return {table,count,iv:iv.toString('hex'),tag:cipher.getAuthTag().toString('hex'),sha256:hash.digest('hex')};
}
async function snapshot(second,k) {
    const connectionString=second ? process.env.TOKKO_DB2_DATABASE_POOLER_URL_5432 :
        validateUsageAuditTarget({...process.env,DATABASE_POOLER_URL_6543:null},primary).connectionString;
    const uri=new URL(connectionString);
    if(uri.search || uri.username!=='postgres.'+(second?secondary:primary) || uri.port!=='5432'
        || !uri.hostname.endsWith('.pooler.supabase.com')) throw Error('target');
    const client=new pg.Client({connectionString,ssl:{rejectUnauthorized:true,
        ca:fs.readFileSync(process.env.TOKKO_SQL_CA_FILE||'.vercel/tokko-shard-prod-ca-2021.crt','utf8')},
        connectionTimeoutMillis:15000,query_timeout:90000});
    client.on('error',()=>{});
    try {
        await client.connect();
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout='60s'; SET LOCAL lock_timeout='1s'");
        const schema=second?'tokko_store':'app_private';
        const version=(await client.query('SELECT max(version) v FROM '+schema+'.schema_migrations')).rows[0].v;
        const supported=second?['20261228_004','20261228_005','20261228_006']:['20261228_004','20261228_005'];
        if(!supported.includes(version)) throw Error('ledger');
        if(second && !(await client.query("SELECT 1 FROM tokko_store.identity WHERE node='db2' AND project=$1",[secondary])).rowCount) throw Error('identity');
        const tables=second?['tokko_store.identity','tokko_store.contact_profiles','tokko_store.objects','tokko_store.directory']:
            ['tokko_operator.profile_control','tokko_operator.profile_retired','app_private.shard_split_pages','app_private.shard_directory','public.contacts'];
        const results=[];
        for(const table of tables) results.push(await save(client,table,k));
        return results;
    } finally {
        await client.query('ROLLBACK').catch(()=>{});
        await client.end().catch(()=>{});
    }
}
async function run(){
    fs.mkdirSync(dir,{recursive:true});
    const k=key(true);
    const manifest=(await Promise.all([snapshot(false,k),snapshot(true,k)])).flat();
    fs.writeFileSync(path.join(dir,'manifest.json'),JSON.stringify(manifest,null,2),{flag:'wx'});
    const check=key(false);
    for(const row of manifest){
        const decrypt=createDecipheriv('aes-256-gcm',check,Buffer.from(row.iv,'hex'));
        decrypt.setAAD(Buffer.from(row.table));
        decrypt.setAuthTag(Buffer.from(row.tag,'hex'));
        const hash=createHash('sha256');
        let count=0;
        await pipeline(fs.createReadStream(path.join(dir,row.table+'.jsonl.gz.aes')),decrypt,createGunzip(),
            async chunks=>{for await(const data of chunks){hash.update(data); for(const byte of data) if(byte===10) count++;}});
        if(count!==row.count || hash.digest('hex')!==row.sha256) throw Error('verification');
        console.log(row.table,count,'verified');
    }
    console.log(path.basename(dir),'complete');
}
run().catch(e=>{console.error('Snapshot failed',e.code || e.name, e.stack?.split('\n').find(x=>x.includes('at ')&&x.includes('backup-profile-split.mjs'))?.match(/:\d+:\d+/)?.[0]);process.exitCode=1;});
