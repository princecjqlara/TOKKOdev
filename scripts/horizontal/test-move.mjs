import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { postgresContacts } from '../../src/lib/shards/horizontal-postgres.mjs';
import { horizontalBucket } from '../../src/lib/shards/horizontal.mjs';
import { placement, nextMove } from './placement.mjs';
import { balanceOnce } from './balance.mjs';
import { prepareDraft } from '../../src/lib/shards/horizontal-bulk.mjs';
import { moveBucket, snapshot, fingerprint, relations } from './move.mjs';

const require=createRequire(resolve('outputs/campaign-scale-tools/package.json'));
const {PGlite}=require('@electric-sql/pglite');
const open=[];
const page='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const sql=name=>readFileSync(new URL('../../database/horizontal/'+name+'.sql',import.meta.url),'utf8');
async function create(files) {
    const db=await PGlite.create();
    open.push(db);
    for(const file of files) await db.exec(sql(file));
    return db;
}
try {
    const coordinator=await create(['bootstrap','coordinator']);
    const owners=new Map();
    const nodes=['primary','db2'];
    const {records,totals}=placement(Array(4096).fill(1),nodes);
    assert.deepEqual(totals,[2048,2048]);
    assert.equal(nextMove(records,nodes),null);
    records[0].n=5;
    assert.equal(nextMove(records,nodes).destination,'db2');
    for(const node of nodes) {
        const db=await create(['bootstrap','relations']);
        if(node==='primary'){
            // Turn the isolated owner into a legacy fixture and adopt its
            // existing files. A heap rewrite would change relfilenode.
            await db.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;
                CREATE SCHEMA app_private; CREATE SCHEMA tokko_operator; CREATE SCHEMA cron;
                CREATE TABLE cron.job(active boolean,jobname text);
                CREATE TABLE tokko_operator.profile_control(mode text,readers_verified boolean);
                INSERT INTO tokko_operator.profile_control VALUES('off',false);
                CREATE TABLE tokko_operator.profile_retired(version uuid);
                ALTER TABLE horizontal.contacts DROP COLUMN bucket;
                ALTER TABLE horizontal.contacts ADD COLUMN profile_version uuid,ADD COLUMN profile_pending boolean NOT NULL DEFAULT false;
            `);
            for(const table of relations)await db.exec(`ALTER TABLE horizontal.${table} SET SCHEMA ${table==='contact_interaction_hourly_stats'?'app_private':'public'}`);
            const files=async()=>(await db.query('SELECT relname,relfilenode FROM pg_class WHERE relname=ANY($1) ORDER BY relname',[relations])).rows;
            const before=await files();
            await assert.rejects(db.exec(sql('adopt')),/Legacy readers/);
            await assert.rejects(db.exec(sql('backfill')),/fully drained/);
            await db.exec("BEGIN;SET LOCAL tokko.horizontal_quiesced='verified';"+sql('backfill')+'COMMIT;');
            await db.exec(`BEGIN;
                SET LOCAL tokko.horizontal_quiesced='verified';
                INSERT INTO public.contacts(page_id,psid) SELECT '${page}',n::text FROM generate_series(1,520)n;`);
            const {rows:[first]}=await db.query('SELECT horizontal.backfill_slots() cursor_id');
            assert.equal((await db.query('SELECT count(*)::int n FROM public.contacts WHERE horizontal_slot IS NULL')).rows[0].n,20);
            await db.query('SELECT horizontal.backfill_slots($1)',[first.cursor_id]);
            assert.equal((await db.query('SELECT count(*)::int n FROM public.contacts WHERE horizontal_slot=horizontal.bucket_for(page_id,psid)')).rows[0].n,520);
            await db.exec('ROLLBACK');
            await db.exec("BEGIN;SET LOCAL tokko.horizontal_quiesced='verified';"+sql('adopt')+'COMMIT;');
            assert.deepEqual(await files(),before);
        }
        await db.exec(sql('store')+sql('queue'));
        owners.set(node,db);
        const slots=records.filter(r=>r.node===node).map(r=>r.bucket);
        await db.query('INSERT INTO horizontal.buckets(bucket,epoch,active) SELECT unnest($1::int[]),1,true',[slots]);
        await coordinator.query("INSERT INTO horizontal.owners(bucket,node,epoch,state) SELECT unnest($1::int[]),$2,1,'ready'",[slots,node]);
    }
    const api=()=>postgresContacts({page_id:page},coordinator,owners);
    const samples=nodes.map((node,i)=>{
        let psid='p'+i;
        while(records[horizontalBucket(page,psid)].node!==node) psid+='0';
        return {psid,name:'Sample '+i,last_interaction_at:'2026-01-01T00:00:00.00000'+(i+1)+'Z'};
    });
    const saved=await api().upsert(samples);
    const ids=saved.map(x=>x.id);
    assert.deepEqual((await api().list()).data.map(x=>x.id),ids.slice().reverse());
    assert.deepEqual((await api().byIds(ids)).map(x=>x.id),ids);
    const draft={id:'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',page_id:page,status:'draft'};
    await assert.rejects(prepareDraft(coordinator,owners,draft,ids),/stopped/);
    for(const db of owners.values())await db.query(
        'INSERT INTO horizontal.campaign_gates(campaign_id,page_id,generation) VALUES($1,$2,1)',[draft.id,page]);
    for(let i=0;i<2;i++)assert.deepEqual(await prepareDraft(coordinator,owners,draft,ids),{recipients:2,owners:2});
    const source=owners.get('primary');
    const bucket=horizontalBucket(page,samples[0].psid);
    const id=ids[0];
    // No external connection. All IDs are synthetic, including a bigint
    // above the JavaScript safe-integer range and a binary inquiry digest.
    await source.exec(`
        INSERT INTO horizontal.contact_tags(contact_id,tag_id) VALUES ('${id}',gen_random_uuid());
        INSERT INTO horizontal.workflow_automation_states(automation_id,contact_id,status)
            VALUES(gen_random_uuid(),'${id}','stopped');
        INSERT INTO horizontal.outbound_message_events(page_id,contact_id,message_id,source_type)
            VALUES('${page}','${id}','test-id','manual');
        INSERT INTO horizontal.tokko_inquiry_events(id,page_id,contact_id,message_digest,kind,source,occurred_at,time_basis,returning_after_days)
            VALUES(9007199254740993,'${page}','${id}',decode(repeat('10',32),'hex'),'inbound','messenger',now(),'provider',7);
        INSERT INTO horizontal.campaign_recipients(campaign_id,contact_id) VALUES(gen_random_uuid(),'${id}');
        INSERT INTO horizontal.contact_interaction_hourly_stats(contact_id,page_id,hour_of_day,first_interaction_at,last_interaction_at)
            VALUES('${id}','${page}',8,now(),now());
        INSERT INTO horizontal.campaign_delivery_failures(campaign_id,contact_id,error_message)
            VALUES(gen_random_uuid(),'${id}','fixture');`);
    const before=fingerprint(await snapshot(source,bucket));
    const plan={bucket,node:'primary',destination:'db2',epoch:1};
    for(const stop of ['frozen','staged','collected','activated']) {
        await assert.rejects(moveBucket(coordinator,owners,plan,async phase=>{
            if(phase===stop)throw Error('simulated crash');
        }),/simulated crash/);
        await assert.rejects(api().upsert(samples));
        await assert.rejects(api().list());
    }
    assert.equal(await balanceOnce(coordinator,owners),'resumed');
    await moveBucket(coordinator,owners,plan);
    assert.deepEqual(await prepareDraft(coordinator,owners,draft,ids),{recipients:2,owners:1});
    assert.equal(fingerprint(await snapshot(owners.get('db2'),bucket)),before);
    const empty=await snapshot(source,bucket);
    for(const name of relations) assert.equal(empty[name],'[]');
    await assert.rejects(source.query('SELECT horizontal.upsert_contacts($1,$2)',[page,
        JSON.stringify([{...samples[0],page_id:page,bucket,epoch:1}])]),/Stale placement/);
    for(let n=0;n<3;n++)assert.deepEqual((await api().upsert(samples)).map(r=>r.id),ids);
    assert.equal((await api().list()).count,2);
    assert.equal(await balanceOnce(coordinator,owners,{limitBytes:1}),'capacity-hold');
    const after=fingerprint(await snapshot(owners.get('db2'),bucket));
    await moveBucket(coordinator,owners,{bucket,node:'db2',destination:'primary',epoch:2});
    assert.equal(fingerprint(await snapshot(source,bucket)),after);
    assert.equal(await balanceOnce(coordinator,owners),'balanced');
    const added=[];
    for(let i=0;added.length<6;i++) {
        const psid='growth-'+i;
        if(records[horizontalBucket(page,psid)].node==='primary')added.push({psid,name:'Growth'});
    }
    const inserted=await api().upsert(added);
    for(let i=0;i<3;i++)assert.equal(await balanceOnce(coordinator,owners),'moved');
    assert.equal(await balanceOnce(coordinator,owners),'balanced');
    assert.deepEqual((await api().upsert(added)).map(r=>r.id),inserted.map(r=>r.id));
    for(const owner of owners.values()) assert.equal((await owner.query('SELECT count(*)::int n FROM horizontal.contacts')).rows[0].n,4);
    console.log('PASS: two physical owners, eight relations, four crash boundaries, stale write, resync, merged search, bulk lookup, reverse transfer');
} finally {
    for(const db of open) await db.close();
}
