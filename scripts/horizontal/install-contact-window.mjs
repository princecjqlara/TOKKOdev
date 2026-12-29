// Additive function only. Validate the existing backup and rehearse the new
// read path against both owners. Never create a campaign or invoke a worker.
import {connect,readManifest,authenticate} from './backup-pair.mjs';
import {readFileSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';
const [id,action]=process.argv.slice(2);
const sig='public.tokko_contact_window(uuid,int,int,boolean,boolean,text,uuid[],uuid[],date,date,text)';
const ddl=readFileSync(new URL('../../database/horizontal/contact-window.sql',import.meta.url),'utf8');
let db,peer,phase='backup';
try{
    assert.ok(/^pair-\d+$/.test(id)&&(!action||action==='--apply'));
    const dir=resolve('.vercel/private-backups',id);
    const items=readManifest(dir);
    assert.equal(items.length,5);
    for(const item of items)await authenticate(dir,item);
    phase='ledger';
    peer=await connect(1);
    assert.equal((await peer.query("SELECT max(version) v FROM horizontal.routing_migrations")).rows[0].v,'20261229_008');
    await peer.end();peer=null;
    db=await connect(0);
    const one=async(sql,args=[]) => (await db.query(sql,args)).rows[0];
    const state=()=>one(`SELECT max(version) v,to_regprocedure($1) IS NOT NULL installed,
        (SELECT max(version) FROM app_private.schema_migrations) app,
        (SELECT NOT pending FROM horizontal.online_control WHERE singleton) idle FROM horizontal.routing_migrations`,[sig]);
    const baseline={v:'20261229_012',installed:false,app:'20261228_005',idle:true};
    const current=await state();
    if(current.v==='20261229_013'&&current.installed){console.log('Already installed');}
    else{
        assert.deepEqual(current,baseline);
        // Save the exact two function definitions and ACLs under this
        // Windows account before changing either filter. No customer rows.
        const filters=()=>one(`SELECT jsonb_agg(jsonb_build_object('ddl',pg_get_functiondef(oid),
            'acl',proacl,'owner',proowner) ORDER BY oid) defs FROM pg_proc WHERE oid IN
            ('horizontal.bulk_members(uuid,text,uuid[],uuid[],uuid[],date,date,text)'::regprocedure,
             'app_private.tokko_bulk_contacts(uuid,text,uuid[],uuid[],uuid[],date,date,text)'::regprocedure)`);
        const saved=await filters();
        assert.equal(saved.defs.length,2);
        const protectedBytes=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
            'Add-Type -AssemblyName System.Security; $s=[Security.Cryptography.ProtectedData]; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd())'+
            '; $e=$s::Protect($b,$null,0); if([Convert]::ToBase64String($s::Unprotect($e,$null,0)) -ne [Convert]::ToBase64String($b)){exit 2}; [Console]::Write([Convert]::ToBase64String($e))'],
            {input:Buffer.from(JSON.stringify(saved)).toString('base64'),windowsHide:true});
        assert.ok(protectedBytes.length>256);
        writeFileSync(resolve(dir,'filters-'+Date.now()+'.dpapi'),protectedBytes,{flag:'wx'});
        const prepare=async()=>{
            await db.query("BEGIN; SET LOCAL lock_timeout='1s'; SET LOCAL statement_timeout='26s'; LOCK TABLE horizontal.routing_migrations IN SHARE ROW EXCLUSIVE MODE");
            assert.deepEqual(await state(),baseline);
            await db.query(ddl);
            await db.query("INSERT INTO horizontal.routing_migrations(version) VALUES('20261229_013')");
            assert.ok((await one(`SELECT NOT has_function_privilege('anon',$1,'execute')
                AND NOT has_function_privilege('authenticated',$1,'execute')
                AND has_function_privilege('service_role',$1,'execute') valid`,[sig])).valid);
        };
        phase='preflight';
        await prepare();
        const {page}=await one('SELECT page_id page FROM public.campaigns ORDER BY total_recipients DESC LIMIT 1');
        const {tag}=await one("SELECT id tag FROM public.tags WHERE owner_id=$1 AND owner_type='page' LIMIT 1",[page]);
        await db.query("SET LOCAL ROLE service_role");
        for(const [skip,tags,want] of [[0,[],true],[50,[],false],[0,tag?[tag]:[],true]]){
            phase='check '+skip+' '+tags.length;
            const t=Date.now();
            const result=await one(`WITH w AS MATERIALIZED (SELECT public.tokko_contact_window(
                $1,$2,50,$3,true,'',$4,'{}',null,null,'include') j),
                rows AS (SELECT e FROM w CROSS JOIN LATERAL jsonb_array_elements(j->'items') e)
                SELECT (SELECT count(*) FROM rows) returned,
                    (SELECT count(DISTINCT e->>'id') FROM rows) uniq,
                    (SELECT count(*) FROM rows WHERE (e->>'page_id')::uuid IS DISTINCT FROM $1) outside,
                    (SELECT count(*) FROM w,jsonb_array_elements(j->'links') l
                        WHERE NOT EXISTS(SELECT FROM rows WHERE e->>'id'=l->>'contact_id')) broken,
                    (j->>'total')::int total FROM w`,[page,skip,want,tags]);
            console.log({skip,filtered:tags.length>0,...result,ms:Date.now()-t});
            assert.equal(result.returned,result.uniq);
            assert.equal(result.outside,'0');assert.equal(result.broken,'0');
            if(want)assert.equal(+result.returned,Math.min(50,result.total));
            else assert.equal(result.total,null);
            if(!tags.length)assert.equal(+result.returned,50);
        }
        phase='rollback';
        await db.query('ROLLBACK');
        assert.deepEqual(await state(),baseline);
        assert.deepEqual(await filters(),saved);
        console.log('Verified rollback');
        if(action==='--apply'){
            phase='commit';
            await prepare();
            await db.query("NOTIFY pgrst,'reload schema'; COMMIT");
            assert.deepEqual(await state(),{...baseline,v:'20261229_013',installed:true});
            console.log('Installed 20261229_013');
        }
    }
}catch(e){
    console.error({phase,code:e.code||e.name,position:e.position,where:e.where?.split('\n').filter(x=>x.startsWith('PL/pgSQL function')).slice(-2)});
    process.exitCode=1;
}finally{await db?.query('ROLLBACK').catch(()=>{});await db?.end().catch(()=>{});await peer?.end().catch(()=>{})}
