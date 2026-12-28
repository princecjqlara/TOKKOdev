// No hosted credentials, clients, scheduled jobs, or senders. Real disposable PostgreSQL via PGlite.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { collect, register, step, transaction } from './shards/worker.mjs';
import { reference, resolveRows } from '../src/lib/shards/transport.mjs';
import { bucket, winner, placementKey } from '../src/lib/shards/placement.mjs';
import { indexStep } from './shards/directory.mjs';
import { searchDirectory } from '../src/lib/shards/search.mjs';
const require = createRequire(resolve('outputs/campaign-scale-tools/package.json'));
const { PGlite } = require('@electric-sql/pglite');
const sql = name => [name,name==='coordinator'?'directory':'search'].map(part=>
    readFileSync(new URL('../database/shards/'+part+'.sql',import.meta.url),'utf8')).join('\n');
const nodes = ['primary','east','west'].map((id,i)=>({
    id,project:String(i+1).repeat(20),state:'active',usedMB:10,limitMB:500,healthy:true
}));
const db = await PGlite.create();
const stores = new Map();
const roles = 'CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;';
const one = async (client,query,params=[]) => (await client.query(query,params)).rows[0]?.v;
const rpc = async (node,operation,p) => {
    const client = stores.get(node.id);
    const args = [node.id,node.project,...Object.entries(p).map(([k,v])=>['p_items','p_entries'].includes(k) ? JSON.stringify(v) : v)];
    return one(client,'SELECT public.tokko_shard_'+operation+'('+args.map((_,i)=>'$'+(i+1)).join(',')+') AS v',args);
};
const page = randomUUID(), campaign = randomUUID();
const list = async () => (await db.query('SELECT id,page_id,best_contact_hours,updated_at FROM contacts ORDER BY id')).rows;
const refs = async () => (await list()).map(c=>reference(c.best_contact_hours,'hours')?.node||'primary');
const failure = async () => (await db.query('SELECT contact_id,diagnostic FROM campaign_delivery_failures ORDER BY contact_id')).rows;
const scan = async (layout,mode) => {
    for(let i=0;i<30;i++) if ((await step(db,layout,mode,rpc)).idle) return;
    throw Error('Did not converge');
};
const directory = () => one(db,'SELECT public.tokko_shard_directory($1) v',[page]);
const build = async () => {
    for(let i=0;i<25;i++) if ((await indexStep(db,nodes,'balance',rpc,16)).idle) return;
    throw Error('Unfinished directory');
};
try {
    await db.exec(roles+`
        CREATE SCHEMA app_private;
        CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
        INSERT INTO app_private.schema_migrations VALUES ('20261216_001','fixture');
        CREATE TABLE pages(id uuid PRIMARY KEY);
        CREATE TABLE contacts(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), page_id uuid REFERENCES pages, psid text,
            name text,last_interaction_at timestamptz,
            best_contact_hours jsonb, updated_at timestamptz DEFAULT '2020-01-01', UNIQUE(page_id,psid));
        CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN NEW.updated_at:=now(); RETURN NEW; END$$;
        CREATE TRIGGER update_contacts_updated_at BEFORE UPDATE ON contacts FOR EACH ROW EXECUTE FUNCTION touch();
        CREATE TABLE campaigns(id uuid PRIMARY KEY,page_id uuid REFERENCES pages,status text);
        CREATE TABLE campaign_delivery_failures(campaign_id uuid REFERENCES campaigns, contact_id uuid REFERENCES contacts,
            diagnostic jsonb,PRIMARY KEY(campaign_id,contact_id));
        INSERT INTO pages VALUES('${page}');
        INSERT INTO campaigns VALUES('${campaign}','${page}','draft');
        INSERT INTO contacts(page_id,psid,best_contact_hours) SELECT '${page}',n::text,
            jsonb_build_array(jsonb_build_object('hour',n%24,'count',n)) FROM generate_series(1,300)n;
        INSERT INTO campaign_delivery_failures SELECT '${campaign}',id,'{"kind":"recipient_unavailable","code":77}' FROM contacts;
    `);
    for(const node of nodes.slice(1)) {
        const client = await PGlite.create();
        stores.set(node.id,client);
        await client.exec(roles);
        const install = async () => {
            await client.query("SELECT set_config('tokko.node',$1,true), set_config('tokko.project',$2,true)",[node.id,node.project]);
            await client.exec(sql('store'));
        };
        await transaction(client,install,true);
        assert.equal(await one(client,"SELECT to_regclass('tokko_store.objects') v"),null);
        await transaction(client,install);
        await client.exec('SET ROLE anon');
        await assert.rejects(rpc(node,'status',{}),/permission denied/);
        await client.exec('RESET ROLE; SET ROLE service_role');
        assert.equal((await rpc(node,'status',{})).version,1);
        await assert.rejects(rpc({...node,project:nodes[0].project},'read',{p_page:page,p_campaign:null,p_tokens:['invalid']}),/binding/);
        await assert.rejects(client.query('SELECT * FROM tokko_store.objects'),/permission denied/);
    }
    await transaction(db,()=>db.exec(sql('coordinator')),true);
    assert.equal(await one(db,"SELECT to_regclass('app_private.shard_progress') v"),null);
    await transaction(db,()=>db.exec(sql('coordinator')));
    await assert.rejects(transaction(db,()=>db.exec(sql('coordinator'))),/compatibility/);
    await db.query('INSERT INTO app_private.shard_split_pages VALUES($1)',[page]);
    const before = await list(), beforeFailures = await failure();
    const two = nodes.slice(0,2);
    await register(db,two,'directory',{expectedLayout:''});
    await assert.rejects(register(db,two,'balance',{expectedLayout:''}),/Layout changed/);
    await indexStep(db,two,'directory',rpc,16);
    assert.equal(await one(db,'SELECT count(*)::int v FROM app_private.shard_directory'),16);
    assert.equal(await directory(),null);
    assert.deepEqual(await list(),before);
    assert.deepEqual(await failure(),beforeFailures);
    assert.equal(await one(db,'SELECT count(*)::int v FROM app_private.shard_pending'),0);
    await register(db,two,'growth');
    await scan(two,'growth');
    assert.deepEqual(await list(),before);
    const psid = Array.from({length:1000},(_,i)=>'new-'+i).find(id=>winner(placementKey(page,id,true),two)==='east');
    const id = await one(db,`INSERT INTO contacts(page_id,psid,best_contact_hours) VALUES($1,$2,'[{"hour":3}]') RETURNING id v`,[page,psid]);
    const detail = () => one(db,'SELECT best_contact_hours v FROM contacts WHERE id=$1',[id]);
    await assert.rejects(step(db,two,'growth',async (node,op,p) => {
        if(op==='verify') return [];
        return rpc(node,op,p);
    }),/Verification/);
    assert.deepEqual(await detail(),[{hour:3}]);
    await step(db,two,'growth',async (node,op,p) => {
        if(op==='verify') await db.query(`UPDATE contacts SET best_contact_hours='[{"hour":8}]' WHERE id=$1`,[id]);
        return rpc(node,op,p);
    });
    assert.deepEqual(await detail(),[{hour:8}]);
    await scan(two,'growth');
    await register(db,two,'balance');
    await scan(two,'balance');
    const first = await refs();
    assert.ok(first.includes('east') && first.includes('primary'));
    assert.deepEqual((await resolveRows(await list(),page,null,two,rpc)).filter(c=>c.id!==id),before);
    assert.deepEqual(await resolveRows(await failure(),page,campaign,two,rpc),beforeFailures);
    assert.equal(await one(db,"SELECT count(*)::int v FROM campaign_delivery_failures WHERE diagnostic->>'kind'='recipient_unavailable'"),300);
    await assert.rejects(register(db,[nodes[0],{...nodes[1],project:'9'.repeat(20)}],'balance'),/replaced/);
    await register(db,nodes,'growth');
    await scan(nodes,'growth');
    assert.deepEqual(await refs(),first);
    await register(db,nodes,'balance');
    await assert.rejects(step(db,two,'balance',rpc),/Register/);
    await scan(nodes,'balance');
    const second = await refs();
    assert.equal(new Set(second).size,3);
    second.forEach((owner,i)=>assert.ok(owner===first[i] || owner==='west'));
    await db.exec(`UPDATE contacts SET name=CASE WHEN psid LIKE '%1%' THEN 'MATCH' ELSE 'Other' END,
        last_interaction_at=CASE WHEN psid LIKE '%2%' THEN NULL ELSE now() END`);
    await build();
    const manifest=await directory();
    assert.equal(manifest.length,256);
    assert.equal(new Set(manifest.map(b=>b.node)).size,2);
    for (const q of ['','match','missing']) {
        const hits=await searchDirectory(manifest,nodes,page,q,10,25,rpc);
        const expected=(await db.query(`SELECT id FROM contacts WHERE name ILIKE $1 ORDER BY last_interaction_at DESC NULLS LAST,id`,['%'+q+'%'])).rows;
        assert.deepEqual(hits,{ids:expected.slice(10,35).map(r=>r.id),count:expected.length});
    }
    await db.query("UPDATE contacts SET name='Changed' WHERE id=$1",[id]);
    assert.equal(await directory(),null);
    await indexStep(db,nodes,'balance',async(n,op,params)=>{
        if(op==='index_store') await db.query("UPDATE contacts SET name='Fresher' WHERE id=$1",[id]);
        return rpc(n,op,params);
    });
    assert.equal(await directory(),null);
    await build();
    assert.deepEqual(await searchDirectory(await directory(),nodes,page,'fresh',0,5,rpc),{ids:[id],count:1});
    const afterEdit=await list();
    assert.deepEqual(await resolveRows(await failure(),page,campaign,nodes,rpc),beforeFailures);
    const hot = nodes.map(n=>n.id==='east'?{...n,usedMB:440}:n);
    await scan(hot,'balance');
    const drained = await refs();
    assert.equal(drained.includes('east'),false);
    const warm = hot.map(n=>n.id==='east'?{...n,usedMB:400}:n);
    await scan(warm,'balance');
    assert.deepEqual(await refs(),drained);
    await assert.rejects(step(db,nodes.map(n=>({...n,healthy:false})),'balance',rpc),/Health check/);
    await scan(nodes,'balance');
    assert.deepEqual(await refs(),second);
    assert.deepEqual(await list().then(r=>r.map(c=>c.updated_at)),afterEdit.map(c=>c.updated_at));
    assert.equal(await collect(db,nodes,rpc),0);
    await db.exec("UPDATE app_private.shard_retired SET eligible_at=now()-interval '1 hour'");
    while (await collect(db,nodes,rpc)) { /* only retired tokens */ }
    assert.deepEqual(await resolveRows(await failure(),page,campaign,nodes,rpc),beforeFailures);
    const removing=await one(db,"SELECT id v FROM contacts WHERE jsonb_typeof(best_contact_hours)='string' LIMIT 1");
    const prior = await one(db,'SELECT best_contact_hours v FROM contacts WHERE id=$1',[removing]);
    await db.query("UPDATE contacts SET best_contact_hours='[]' WHERE id=$1",[removing]);
    const ret = reference(prior,'hours');
    assert.equal(await one(db,'SELECT count(*)::int v FROM app_private.shard_retired WHERE token=$1',[ret.token]),1);
    await db.query("UPDATE contacts SET best_contact_hours=$2::jsonb,updated_at='2020-01-01' WHERE id=$1",
        [removing,JSON.stringify(removing===id ? [{hour:8}] : before.find(row=>row.id===removing).best_contact_hours)]);
    await register(db,nodes,'restore');
    assert.equal(await directory(),null);
    await scan(nodes,'restore');
    const withoutEdit=rows=>rows.filter(c=>c.id!==id && c.id!==removing).map(({id,best_contact_hours})=>({id,best_contact_hours}));
    assert.deepEqual(withoutEdit(await list()),withoutEdit(before));
    assert.deepEqual((await list()).find(c=>c.id===removing).best_contact_hours,
        removing===id ? [{hour:8}] : before.find(row=>row.id===removing).best_contact_hours);
    assert.deepEqual(await failure(),beforeFailures);
    assert.deepEqual(await detail(),[{hour:8}]);
    assert.equal(await one(db,'SELECT status v FROM campaigns'),'draft');
    assert.equal(bucket(page,psid),bucket(page.toUpperCase(),psid));
    console.log('PASS: 3 isolated databases, rollback preflight, privileges, growth, stale writes, verified transfer, expansion, retirement and full restore.');
} finally {
    for (const client of stores.values()) await client.close();
    await db.close();
}
