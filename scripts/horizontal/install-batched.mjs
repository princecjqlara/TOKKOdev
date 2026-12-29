// Fixed, additive routing migration. Run from maintained root after restoring
// and rehearsing the encrypted pair. The default mode always rolls back.
import {connect,readManifest,authenticate} from './backup-pair.mjs';
import {readFileSync,existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import assert from 'node:assert/strict';
const [id,mode]=process.argv.slice(2);
const apply=mode==='--apply';
const clients=[];
const before=['20261229_011','20261229_007'],after=['20261229_012','20261229_008'];
const sql=name=>readFileSync(new URL('../../database/horizontal/'+name+'.sql',import.meta.url),'utf8').replaceAll('\r','');
const common=sql('batched-owner');
const updates=[common+'\n'+sql('batched-audience')+'\n'+sql('batched-inquiries')+'\n'+sql('batched-selection'),common];
const one=async(db,q,args=[]) => (await db.query(q,args)).rows[0];
let phase='backup';
async function fingerprint(db,i){
    return one(db,`SELECT (SELECT max(version) FROM horizontal.routing_migrations) version,
        (SELECT max(version) FROM ${i?'tokko_store':'app_private'}.schema_migrations) app,
        (SELECT md5(string_agg(p.oid::text||p.prosrc||coalesce(p.proconfig::text,'')||coalesce(p.proacl::text,''),',' ORDER BY p.oid))
         FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('app_private','public','horizontal')) funcs,
        (SELECT md5(string_agg(ftrelid::text||coalesce(ftoptions::text,''),',' ORDER BY ftrelid)) FROM pg_foreign_table) options,
        (SELECT count(*) FROM horizontal.buckets WHERE active) buckets,
        ${i?'NOT EXISTS(SELECT FROM horizontal.online_journal WHERE ticket IS NOT NULL)':
        'horizontal.assert_layout() AND NOT EXISTS(SELECT FROM horizontal.online_control WHERE pending)'} idle`);
}
async function migrate(i,commit){
    const db=clients[i],name=i?'db2':'primary';
    phase=name+' '+(commit?'install':'preflight');
    const prior=await fingerprint(db,i);
    assert.equal(prior.app,i?'20261228_006':'20261228_005');
    assert.ok(prior.idle);
    if(prior.version===after[i]){console.log(name,'already installed');return}
    assert.equal(prior.version,before[i]);
    for(let attempt=0;;attempt++){
        try{
            await db.query("BEGIN; SET LOCAL lock_timeout='900ms'; SET LOCAL statement_timeout='12s'; LOCK TABLE horizontal.routing_migrations IN SHARE ROW EXCLUSIVE MODE");
            assert.deepEqual(await fingerprint(db,i),prior);
            await db.query(updates[i]);
            await db.query('INSERT INTO horizontal.routing_migrations(version) VALUES ($1)',[after[i]]);
            const ok=await one(db,`SELECT position('BETWEEN 501 AND 20000' in prosrc)>0 valid FROM pg_proc
                WHERE oid='horizontal.process_recipients()'::regprocedure`);
            assert.ok(ok.valid);
            if(!i){
                assert.ok((await one(db,`SELECT NOT has_function_privilege('anon',oid,'execute')
                    AND NOT has_function_privilege('authenticated',oid,'execute')
                    AND NOT has_function_privilege('service_role',oid,'execute') private
                    FROM pg_proc WHERE oid='horizontal.bulk_members(uuid,text,uuid[],uuid[],uuid[],date,date,text)'::regprocedure`)).private);
                await db.query("NOTIFY pgrst, 'reload schema'");
            }
            const staged=await fingerprint(db,i);
            assert.equal(staged.version,after[i]);
            assert.equal(staged.buckets,prior.buckets);
            assert.ok(staged.idle);
            await db.query(commit?'COMMIT':'ROLLBACK');
            assert.deepEqual(await fingerprint(db,i),commit?staged:prior);
            console.log({name,commit,rollbackVerified:!commit,version:commit?after[i]:before[i]});
            break;
        } catch(e) {
            await db.query('ROLLBACK').catch(()=>{});
            if(e.code!=='55P03'||attempt>=4)throw e;
            await wait(2000+attempt*1200);
        }
    }
}
try{
    assert.ok(/^pair-\d+$/.test(id)&&(!mode||apply));
    const dir=resolve('.vercel/private-backups',id);
    const files=readManifest(dir);
    assert.equal(files.length,5);
    for(const item of files)await authenticate(dir,item);
    if(apply)for(const result of ['batched-passed','specific-passed'])assert.ok(existsSync(resolve(dir,'rehearsal',result)));
    phase='connect';
    for(const i of [0,1])clients.push(await connect(i));
    for(const i of [1,0])await migrate(i,false);
    if(apply)for(const i of [1,0])await migrate(i,true);
} catch(e) {
    console.error({phase,code:e.code||e.name,position:e.position,line:e.stack?.match(/install-batched.mjs:(\d+)/)?.[1],
        where:e.where?.split('\n').filter(x=>x.startsWith('PL/pgSQL function')).slice(-4)});
    process.exitCode=1;
} finally { for(const db of clients)await db.end().catch(()=>{}); }
