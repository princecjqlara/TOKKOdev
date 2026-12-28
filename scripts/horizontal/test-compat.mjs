// Two synthetic owners, no database credentials or network.
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';
import { horizontalBucket } from '../../src/lib/shards/horizontal.mjs';
const require=createRequire(resolve(process.env.TOKKO_TEST_TOOLS||'outputs/campaign-scale-tools/package.json'));
const {PGlite}=require('@electric-sql/pglite');
const db=await PGlite.create();
const sql=name=>readFileSync(new URL('../../database/horizontal/'+name+'.sql',import.meta.url),'utf8');
const one=async (s,p=[])=> (await db.query(s,p)).rows[0].v;
const page='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const tag='eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
const inputs=['alice','bob'].map(psid=>({page_id:page,psid,name:psid,best_contact_hour:4,interaction_count:9}));
const slot=horizontalBucket(page,'bob');
const upsert=(rows,ignore=false)=>one('SELECT public.tokko_horizontal_upsert_contacts($1,$2,$3) v',[page,JSON.stringify(rows),ignore]);
const children=(table,rows,ignore=false)=>one('SELECT public.tokko_horizontal_upsert_children($1,$2,$3) v',[table,JSON.stringify(rows),ignore]);
try {
    await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE SCHEMA app_private;');
    const [localMutation,routeMutation]=sql('mutations').split('-- COORDINATOR ONLY');
    for(const node of ['horizontal','horizontal_peer']) {
        for(const f of ['bootstrap','relations','store','visible','write-owner','recipient-owner']) {
            await db.exec(sql(f).replace(/\bhorizontal\b/g,node));
        }
        await db.exec(localMutation.replace(/\bhorizontal\b/g,node));
    }
    await db.exec(sql('coordinator')+sql('compat')+sql('write-coordinator')+routeMutation);
    await db.exec(`CREATE TABLE public.insight_sample(page_id uuid,contact_id uuid,payload jsonb);
        CREATE FUNCTION public.record_tokko_inquiry_events(uuid,uuid,jsonb,boolean) RETURNS void LANGUAGE sql AS
        $$ INSERT INTO public.insight_sample VALUES ($1,$2,$3) $$;`);
    await db.exec(`INSERT INTO horizontal.owners(bucket,node,epoch,state)
        SELECT b,CASE WHEN b=${slot} THEN 'db2' ELSE 'primary' END,1,'ready' FROM generate_series(0,4095)b;
        INSERT INTO horizontal.buckets SELECT bucket,epoch,true FROM horizontal.owners WHERE node='primary';
        INSERT INTO horizontal_peer.buckets VALUES(${slot},1,true);`);
    const rows=await upsert(inputs);
    await db.exec(`CREATE TABLE public.campaigns(id uuid PRIMARY KEY,page_id uuid,is_loop boolean DEFAULT false,
        recurrence text DEFAULT 'none',sent_count int DEFAULT 0,failed_count int DEFAULT 0,
        failure_counts jsonb DEFAULT '{}',updated_at timestamptz);
        CREATE FUNCTION app_private.classify_delivery_failure(text) RETURNS text LANGUAGE sql AS $$ SELECT 'unknown'::text $$;
        INSERT INTO public.campaigns(id,page_id) VALUES('${tag}','${page}');`+sql('recipient-coordinator'));
    const recipients=rows.map(c=>({contact_id:c.id}));
    const enqueue=()=>one("SELECT horizontal.route_recipients($1,NULL,$2,'enqueue') v",[tag,JSON.stringify(recipients)]);
    assert.equal(await enqueue(),2);
    assert.equal(await enqueue(),0);
    const claim=async()=>db.exec(['horizontal','horizontal_peer'].map(schema=>
        `UPDATE ${schema}.campaign_recipients SET status='processing',claim_token='${page}',claimed_at=now();`).join(''));
    await claim();
    await assert.rejects(db.exec('DELETE FROM public.campaign_recipients'),/Claimed recipient/);
    const results=[{...recipients[0],success:true},{...recipients[1],success:false,diagnostic:{kind:'rate_limited'}}];
    const finish=(batch,token=page)=>one("SELECT public.finish_campaign_recipient_batch($1,$2,$3) v",[tag,token,JSON.stringify(batch)]);
    await assert.rejects(finish(results,tag),/Unmatched claim/);
    assert.equal(await finish(results),2);
    assert.equal(await finish(results),2);
    assert.equal(await finish(results.slice(1)),1);
    await assert.rejects(finish([{...results[0],success:false}]),/Conflicting checkpoint/);
    assert.equal(await one("SELECT count(*)::int v FROM public.campaign_recipients"),0);
    assert.equal(await one("SELECT count(*)::int v FROM public.campaign_delivery_failures WHERE attempt_count=1"),1);
    assert.equal(await one("SELECT sent_count=1 AND failed_count=1 AND failure_counts='{\"rate_limited\":1}'::jsonb v FROM public.campaigns"),true);
    assert.equal(rows.length,2);
    assert.equal(await one('SELECT count(*)::int v FROM horizontal.contacts'),1);
    assert.equal(await one('SELECT count(*)::int v FROM horizontal_peer.contacts'),1);
    assert.equal(await one('SELECT count(*)::int v FROM public.contacts'),2);
    const again=await upsert(inputs.map(c=>({...c,name:null,best_contact_hour:null})));
    assert.deepEqual(again.map(c=>c.id),rows.map(c=>c.id));
    assert(again.every(c=>c.name===null&&c.best_contact_hour===null));
    assert.deepEqual(await upsert(inputs,true),[]);
    const imported=inputs.map(c=>({...c,interaction_count:1}));
    await one("SELECT horizontal.route_contacts($1,$2,'import') v",[page,JSON.stringify(imported)]);
    assert.equal(await one("SELECT count(*)::int v FROM public.contacts WHERE interaction_count=9 AND name=psid"),2);
    const links=rows.map(c=>({contact_id:c.id,tag_id:tag}));
    assert.equal((await children('contact_tags',links,true)).length,2);
    assert.deepEqual(await children('contact_tags',links,true),[]);
    const workflows=rows.map(c=>({contact_id:c.id,automation_id:tag,current_step_index:5,next_step_at:'2026-01-01T00:00:00Z'}));
    await children('workflow_automation_states',workflows);
    await children('workflow_automation_states',workflows.map(({contact_id,automation_id})=>({contact_id,automation_id,status:'stopped',next_step_at:null})));
    assert.equal(await one("SELECT count(*)::int v FROM public.workflow_automation_states WHERE status='stopped' AND current_step_index=5 AND next_step_at IS NULL"),2);
    const messages=[...rows,{id:null}].map((c,i)=>({contact_id:c.id,page_id:page,message_id:'msg-'+i,source_type:'manual'}));
    for(let i=0;i<2;i++)assert.equal((await children('outbound_message_events',messages)).length,3);
    assert.equal(await one('SELECT count(*)::int v FROM public.outbound_message_events'),3);
    assert.equal(await one('SELECT count(*)::int v FROM public.insight_sample'),4);
    await assert.rejects(children('outbound_message_events',[{...messages[0],page_id:tag}]));
    await assert.rejects(children('contact_tags',[{...links[0],contact_id:tag}],true));
    await assert.rejects(upsert([{...inputs[0],page_id:tag}]));
    await assert.rejects(upsert([{...inputs[0],bucket:slot}]));
    await db.exec('SET ROLE anon');
    await assert.rejects(upsert(inputs));
    await assert.rejects(db.query('SELECT * FROM public.contacts'));
    await db.exec('RESET ROLE;SET ROLE service_role');
    assert.equal((await upsert(inputs)).length,2);
    assert.equal(await one('SELECT count(*)::int v FROM public.contacts'),2);
    await assert.rejects(db.exec("UPDATE public.contacts SET psid='another'"),/Immutable/);
    assert.equal((await db.query("UPDATE public.contacts SET name='edited' RETURNING id")).rows.length,2);
    await db.exec("UPDATE public.contacts SET last_inbound_at='2026-12-01T00:00:00Z'; UPDATE public.contacts SET last_inbound_at=NULL");
    assert.equal(await one("SELECT count(*)::int v FROM public.contacts WHERE last_inbound_at='2026-12-01T00:00:00Z'"),2);
    await assert.rejects(db.exec('DELETE FROM public.contacts'),/dependent records/);
    assert.equal(await one("SELECT count(*)::int v FROM public.contacts WHERE name='edited'"),2);
    assert.equal((await db.query("DELETE FROM public.contact_tags RETURNING id")).rows.length,2);
    assert.equal((await db.query("DELETE FROM public.outbound_message_events RETURNING id")).rows.length,3);
    await db.exec('RESET ROLE');
    await assert.rejects(db.exec(`INSERT INTO horizontal_peer.mutate(relation_name,slot,placement_epoch,prior)
        SELECT 'contacts',bucket,1,(to_jsonb(c)-'bucket')||'{"name":"stale"}' FROM horizontal_peer.contacts c`),/Concurrent/);
    await db.exec('RESET ROLE; UPDATE horizontal_peer.buckets SET active=false');
    await assert.rejects(upsert(inputs));
    console.log('PASS two-owner dashboard reads, sync, partial import, webhook, tags, workflow stops, attribution, permissions and stale writes');
} catch(e) {
    console.error(e.message,e.where,e.stack?.split('\n').filter(s=>s.includes('test-compat')).join('\n'));
    process.exitCode=1;
} finally {await db.close();}
