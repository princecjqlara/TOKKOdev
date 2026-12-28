// Synthetic pre-cutover router. No tokens, networks, workers or provider calls.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
const require=createRequire(resolve(process.env.TOKKO_TEST_TOOLS||'outputs/campaign-scale-tools/package.json'));
const {PGlite}=require('@electric-sql/pglite');
const db=await PGlite.create();
const sql=name=>readFileSync(new URL('../../database/horizontal/'+name+'.sql',import.meta.url),'utf8');
const one=async q=>(await db.query(q)).rows[0].v;
const page='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const campaign='bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
try{
    await db.exec("CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;CREATE SCHEMA horizontal_peer;");
    await db.exec(sql('bootstrap')+sql('coordinator'));
    const [metadata,reads]=sql('routing').split('-- AFTER LINK');
    await db.exec(metadata);
    await db.exec(`CREATE TABLE public.contacts(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),page_id uuid,psid text);
        CREATE TABLE public.campaigns(id uuid PRIMARY KEY,page_id uuid);
        CREATE TABLE public.campaign_recipients(campaign_id uuid,contact_id uuid,status text,claim_token uuid,
            claimed_at timestamptz,scheduled_at timestamptz,next_scheduled_at timestamptz);
        CREATE TABLE horizontal_peer.live_contacts(LIKE public.contacts INCLUDING DEFAULTS,bucket int,epoch bigint);
        CREATE TABLE horizontal_peer.live_campaign_recipients(LIKE public.campaign_recipients);
        INSERT INTO public.contacts(page_id,psid) VALUES('${page}','local');
        INSERT INTO public.campaigns VALUES('${campaign}','${page}');
        INSERT INTO public.campaign_recipients SELECT '${campaign}',id,'pending' FROM public.contacts;`);
    await db.exec(reads);
    const slot=await one(`SELECT horizontal.bucket_for('${page}','remote') v`);
    const resolveOwner=()=>one(`SELECT node v FROM horizontal.resolve_owner('${page}','remote')`);
    const recipients=()=>one('SELECT count(*)::int v FROM horizontal.recipient_routes');
    assert.equal(await one("SELECT count(*)::int v FROM horizontal.owners"),4096);
    assert.equal(await resolveOwner(),'primary');
    assert.equal(await recipients(),1);
    await db.exec(`UPDATE horizontal.owners SET state='moving',destination='db2' WHERE bucket=${slot}`);
    await assert.rejects(resolveOwner(),/Unavailable/);
    await db.exec(`UPDATE horizontal.owners SET state='ready',destination=NULL,node='db2',epoch=2 WHERE bucket=${slot}`);
    await assert.rejects(resolveOwner(),/Unavailable/);
    await db.exec(`DELETE FROM horizontal.buckets WHERE bucket=${slot};
        INSERT INTO horizontal_peer.live_contacts(page_id,psid,bucket,epoch) VALUES('${page}','remote',${slot},2);
        INSERT INTO horizontal_peer.live_campaign_recipients SELECT '${campaign}',id,'pending' FROM horizontal_peer.live_contacts;`);
    assert.equal(await resolveOwner(),'db2');
    assert.equal(await recipients(),2);
    assert.equal(await one('SELECT count(*)::int v FROM public.campaign_recipients'),1);
    await db.exec("UPDATE horizontal_peer.live_contacts SET epoch=1");
    await assert.rejects(recipients(),/Ownership mismatch/);
    await db.exec('UPDATE horizontal_peer.live_contacts SET epoch=2;UPDATE public.campaigns SET page_id=gen_random_uuid()');
    await assert.rejects(recipients(),/mismatched/);
    for(const role of ['anon','authenticated','service_role']){
        await db.exec('SET ROLE '+role);
        await assert.rejects(recipients(),/permission denied/);
        await assert.rejects(resolveOwner(),/permission denied/);
        await db.exec('RESET ROLE');
    }
    console.log('PASS private routing, both stores, stale epoch, ownership transition, Page mismatch, application permissions');
}catch(e){console.error(e.message,e.code);process.exitCode=1}
finally{await db.close()}
