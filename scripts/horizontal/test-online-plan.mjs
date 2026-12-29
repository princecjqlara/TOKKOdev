// In-memory fixture. No customer data, environment credentials or remote calls.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const require=createRequire(resolve(process.env.TOKKO_TEST_TOOLS || 'outputs/campaign-scale-tools/package.json'));
const {PGlite}=require('@electric-sql/pglite');
const sql=name=>readFileSync(new URL('../../database/horizontal/'+name+'.sql',import.meta.url),'utf8');
const [common,grant,coordinator]=sql('online-plan').split(/-- (?:DB2|COORDINATOR) ONLY/);
const db=await PGlite.create();
const rows=async (q,args=[]) => (await db.query(q,args)).rows;
const plan=(main=350000000,peer=299999999)=>rows('SELECT * FROM horizontal.online_candidates($1,$2)',[main,peer]);

try {
    await db.exec(`
        CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE ROLE tokko_horizontal_link;
        CREATE SCHEMA horizontal_peer;
        ${sql('bootstrap')}${sql('coordinator')}${sql('relations')}${common}${grant}
        CREATE TABLE horizontal_peer.online_inventory AS SELECT * FROM horizontal.online_inventory;
        ${coordinator.slice(coordinator.indexOf('CREATE FUNCTION horizontal.online_direction'))}
        INSERT INTO horizontal.owners(bucket,epoch,node,state)
            SELECT b,1,CASE WHEN b<2048 THEN 'primary' ELSE 'db2' END,'ready' FROM generate_series(0,4095) b;
        INSERT INTO horizontal.buckets SELECT bucket,epoch,true FROM horizontal.owners;
        INSERT INTO horizontal.contacts(id,page_id,psid,bucket)
            SELECT gen_random_uuid(),p,'sample',horizontal.bucket_for(p,'sample') FROM (SELECT gen_random_uuid() p) v;
        INSERT INTO horizontal.contact_tags(contact_id,tag_id) SELECT id,gen_random_uuid() FROM horizontal.contacts;
        INSERT INTO horizontal.workflow_automation_states(automation_id,contact_id) SELECT gen_random_uuid(),id FROM horizontal.contacts;
        INSERT INTO horizontal.outbound_message_events(page_id,contact_id,message_id,source_type)
            SELECT page_id,id,'event','manual' FROM horizontal.contacts;
        INSERT INTO horizontal.tokko_inquiry_events(id,page_id,contact_id,message_digest,kind,source,occurred_at,time_basis,returning_after_days)
            SELECT 1,page_id,id,decode(repeat('01',32),'hex'),'inbound','messenger',now(),'provider',7 FROM horizontal.contacts;
        INSERT INTO horizontal.campaign_recipients(campaign_id,contact_id) SELECT gen_random_uuid(),id FROM horizontal.contacts;
        INSERT INTO horizontal.contact_interaction_hourly_stats(contact_id,page_id,hour_of_day,first_interaction_at,last_interaction_at)
            SELECT id,page_id,8,now(),now() FROM horizontal.contacts;
        INSERT INTO horizontal.campaign_delivery_failures(campaign_id,contact_id,error_message)
            SELECT gen_random_uuid(),id,'sample' FROM horizontal.contacts;`);
    const tables=['contacts','contact_tags','workflow_automation_states','outbound_message_events',
        'tokko_inquiry_events','campaign_recipients','contact_interaction_hourly_stats','campaign_delivery_failures'];
    const sum=tables.map(t=>`(SELECT pg_column_size(r) FROM horizontal.${t} r)`).join('+');
    assert.deepEqual(await rows(`SELECT contacts,row_count,estimated_bytes=(${sum}) AS complete
        FROM horizontal.online_inventory WHERE estimated_bytes>0`),[{contacts:1,row_count:8,complete:true}]);
    await db.exec('UPDATE horizontal.buckets SET active=false WHERE bucket IN (SELECT bucket FROM horizontal.contacts)');
    assert.deepEqual(await rows('SELECT FROM horizontal.online_inventory WHERE estimated_bytes>0'),[]);
    assert.deepEqual(await rows(`SELECT
        has_table_privilege('tokko_horizontal_link','horizontal.online_inventory','SELECT') AS aggregates,
        has_table_privilege('service_role','horizontal.online_inventory','SELECT') AS exposed,
        has_function_privilege('service_role','horizontal.online_candidates(bigint,bigint,integer)','EXECUTE') AS callable`),
    [{aggregates:true,exposed:false,callable:false}]);

    // Substitute deterministic aggregate rows to model a full pair.
    await db.exec(`ALTER VIEW horizontal.online_inventory RENAME TO measured;
        CREATE TABLE horizontal.online_inventory AS SELECT bucket,epoch,100::bigint AS contacts,
            50000::bigint AS estimated_bytes,200::bigint AS row_count FROM horizontal.owners WHERE node='primary';
        INSERT INTO horizontal_peer.online_inventory SELECT bucket,epoch,100,40000,200 FROM horizontal.owners WHERE node='db2';`);
    for (const pair of [[349999999,100000000],[350000000,300000000],[399999999,349999999],
        [450000000,350000000],[350000000,450000000],[450000000,342000000],[null,400000000],
        [400000000,null],[400000000,0],[-1,400000000]]) assert.deepEqual(await plan(...pair),[]);
    const equal=await plan();
    assert.equal(equal.length,8);
    const next=await rows('SELECT bucket FROM horizontal.online_candidates(350000000,299999999,8)');
    assert.deepEqual(next.map(x=>x.bucket),[8,9,10,11,12,13,14,15]);
    assert.deepEqual(equal[0],{bucket:0,source:'primary',destination:'db2',estimated_bytes:50000,contacts:100});
    assert.deepEqual(await plan(450000000,341800001),[]);
    assert.equal((await plan(450000000,341800000)).length,8);
    assert.deepEqual(await plan(299999999,350000000),[]); // physical gap opposes live-byte gap

    await db.exec(`UPDATE horizontal.online_inventory SET estimated_bytes=1000000 WHERE bucket<=3;
        UPDATE horizontal.online_inventory SET contacts=129 WHERE bucket=0;
        UPDATE horizontal.online_inventory SET row_count=2049 WHERE bucket=4;
        UPDATE horizontal.online_inventory SET row_count=2048 WHERE bucket=3;
        UPDATE horizontal.online_inventory SET estimated_bytes=1000001 WHERE bucket=1;
        UPDATE horizontal.online_inventory SET contacts=128 WHERE bucket=2;
        UPDATE horizontal.online_inventory SET contacts=43 WHERE bucket=3;`);
    assert.deepEqual((await plan()).map(x=>x.bucket),[3,2,5,6,7,8,9,10]);
    await db.exec(`UPDATE horizontal_peer.online_inventory SET contacts=104;
        UPDATE horizontal.online_inventory SET estimated_bytes=50000,contacts=100;`);
    assert.deepEqual(await plan(),[]); // do not worsen significant count skew
    await db.exec('UPDATE horizontal_peer.online_inventory SET estimated_bytes=60000');
    assert.deepEqual((await plan(299999999,350000000))[0],
        {bucket:2048,source:'db2',destination:'primary',estimated_bytes:60000,contacts:104});

    for (const change of [
        'DELETE FROM horizontal_peer.online_inventory WHERE bucket=2048',
        'INSERT INTO horizontal_peer.online_inventory SELECT * FROM horizontal.online_inventory WHERE bucket=0',
        'UPDATE horizontal.online_inventory SET epoch=2 WHERE bucket=0',
        "UPDATE horizontal.owners SET state='moving',destination='db2' WHERE bucket=0",
        "UPDATE horizontal.owners SET node='db2' WHERE bucket=0",
    ]) {
        await db.exec('BEGIN;'+change);
        assert.deepEqual(await plan(299999999,350000000),[]);
        await db.exec('ROLLBACK');
    }
    // A move closes the live-byte gap even when pg_database_size stays high.
    await db.exec(`UPDATE horizontal_peer.online_inventory SET estimated_bytes=50000,contacts=100;
        UPDATE horizontal.online_inventory SET estimated_bytes=150002 WHERE bucket=0;`);
    assert.deepEqual(await plan(),[]); // contact skew would outweigh the byte improvement
    await db.exec('UPDATE horizontal.online_inventory SET estimated_bytes=160000 WHERE bucket=0');
    assert.equal((await plan())[0].bucket,1);
    await db.exec(`WITH moved AS (DELETE FROM horizontal.online_inventory WHERE bucket=1 RETURNING *)
        INSERT INTO horizontal_peer.online_inventory SELECT bucket,epoch+1,contacts,estimated_bytes,row_count FROM moved;
        UPDATE horizontal.owners SET epoch=epoch+1,node='db2' WHERE bucket=1;`);
    assert.deepEqual(await plan(),[]);
    console.log('PASS inventory, access, thresholds, headroom, byte/count scoring, bounds, stale placements and bloat');
} finally {
    await db.close();
}
