// In-memory only. The peer schema stands in for the remote FDW transaction.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { horizontalBucket } from '../../src/lib/shards/horizontal.mjs';

const require = createRequire(resolve(process.env.TOKKO_TEST_TOOLS || 'outputs/campaign-scale-tools/package.json'));
const { PGlite } = require('@electric-sql/pglite');
const db = await PGlite.create();
const sql = name => readFileSync(new URL('../../database/horizontal/' + name + '.sql', import.meta.url), 'utf8');
const [owner, coordinator] = sql('claims').split('-- COORDINATOR ONLY');
const query = async (text, args = []) => (await db.query(text, args)).rows;
const page = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const other = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const campaign = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const id = n => '00000000-0000-0000-0000-' + String(n).padStart(12, '0');
const claim = (size = 25, due = null, unscheduled = false, lease = '10 minutes') =>
    query('SELECT * FROM public.claim_campaign_recipients($1,$2,$3,$4,$5)',
        [campaign, size, due, unscheduled, lease]);
const due = '2026-04-01T00:00:00Z';
const activate = `UPDATE public.pages SET campaign_delivery_owner=gen_random_uuid(),
    campaign_delivery_lease_until=now()+interval '10 minutes',campaign_delivery_cooldown_until=NULL`;
const processing = async () => (await query(`SELECT contact_id FROM public.campaign_recipients
    WHERE status='processing' ORDER BY contact_id`)).map(r => r.contact_id);
try {
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE SCHEMA app_private;
        CREATE TABLE public.pages(id uuid PRIMARY KEY,campaign_delivery_owner uuid,
            campaign_delivery_lease_until timestamptz,campaign_delivery_cooldown_until timestamptz);
        CREATE TABLE public.campaigns(id uuid PRIMARY KEY,page_id uuid,status text,
            next_attempt_at timestamptz,is_loop boolean,loop_status text);
        INSERT INTO public.pages(id) VALUES('${page}');
        INSERT INTO public.campaigns VALUES('${campaign}','${page}','sending',NULL,false,'stopped');`);
    for (const schema of ['horizontal','horizontal_peer']) {
        for (const part of [...['bootstrap','relations','store','queue','visible'].map(sql), owner]) {
            await db.exec(part.replace(/\bhorizontal\b/g, schema));
        }
    }
    await db.exec(sql('coordinator') + sql('compat') + coordinator);
    const fixtures = [
        // Interleave owner, UUID and due order. Include both scheduling columns.
        [1, '2026-03-30'], [2, '2026-03-20'], [3, null, '2026-03-10'],
        [4, null], [5, '2027-01-01'], [6, '2026-03-01'], [7, '2026-03-01'],
        [8, '2026-03-01'], [9, '2026-03-01'], [10, '2026-03-01']
    ];
    const bucket = n => horizontalBucket(n === 10 ? other : page, String(n));
    const peerBuckets = fixtures.filter(([n]) => !(n % 2)).map(([n]) => bucket(n));
    await db.exec(`INSERT INTO horizontal.owners(bucket,node,epoch,state)
        SELECT b,CASE WHEN b IN (${peerBuckets}) THEN 'db2' ELSE 'primary' END,7,'ready' FROM generate_series(0,4095)b;
        INSERT INTO horizontal.buckets SELECT bucket,epoch,true FROM horizontal.owners WHERE node='primary';
        INSERT INTO horizontal_peer.buckets SELECT bucket,epoch,true FROM horizontal.owners WHERE node='db2';`);
    for (const [n, scheduled, next = null] of fixtures) {
        const schema = n % 2 ? 'horizontal' : 'horizontal_peer';
        await query(`INSERT INTO ${schema}.contacts(id,page_id,psid,bucket,name,best_contact_hour)
            VALUES($1,$2,$3,$4,$5,$6)`, [id(n), n === 10 ? other : page, String(n), bucket(n), 'test'+n, n]);
        await query(`INSERT INTO ${schema}.campaign_recipients(campaign_id,contact_id,scheduled_at,next_scheduled_at)
            VALUES($1,$2,$3,$4)`, [campaign, id(n), scheduled, next]);
    }
    await db.exec(`UPDATE horizontal_peer.campaign_recipients SET status='processing',claimed_at=now()-interval '15 minutes',
        claim_token=gen_random_uuid() WHERE contact_id IN ('${id(6)}','${id(8)}');
        UPDATE horizontal.campaign_recipients SET status='processing',claimed_at=now()-interval '4 minutes',
        claim_token=gen_random_uuid() WHERE contact_id='${id(7)}';
        UPDATE horizontal.campaign_recipients SET status='sent' WHERE contact_id='${id(9)}';
        INSERT INTO horizontal_peer.queue_leases
        SELECT campaign_id,contact_id,'${page}',${bucket(8)},7,1,claim_token,now()-interval '5 minutes',now()-interval '7 minutes'
        FROM horizontal_peer.campaign_recipients WHERE contact_id='${id(8)}';`);

    for (const role of ['anon','authenticated']) {
        await db.exec('SET ROLE ' + role);
        await assert.rejects(claim(), /permission denied/);
        await db.exec('RESET ROLE');
    }
    await db.exec('SET ROLE service_role');
    await assert.rejects(query('INSERT INTO horizontal_peer.claim_batch DEFAULT VALUES'), /permission denied/);
    await assert.rejects(claim(501), /p_batch_size/);
    await assert.rejects(claim(null), /p_batch_size/);
    await assert.rejects(claim(10, null, false, '59 seconds'), /p_lease/);
    await assert.rejects(claim(10, null, false, '61 minutes'), /p_lease/);
    assert.deepEqual(await claim(), []); // no Page lease
    await db.exec(`RESET ROLE; ${activate}; UPDATE public.campaigns SET status='draft'`);
    assert.deepEqual(await claim(), []);
    await db.exec("UPDATE public.campaigns SET status='sending',next_attempt_at=now()+interval '1 hour'");
    assert.deepEqual(await claim(), []);
    await db.exec("UPDATE public.campaigns SET next_attempt_at=NULL; UPDATE public.pages SET campaign_delivery_cooldown_until=now()+interval '1 hour'");
    assert.deepEqual(await claim(), []);
    await db.exec(`${activate}; UPDATE horizontal.owners SET epoch=8 WHERE bucket=${bucket(3)}`);
    await assert.rejects(claim(), /Stale or ambiguous owner/);
    await db.exec(`UPDATE horizontal.owners SET epoch=7;
        INSERT INTO horizontal_peer.campaign_gates(campaign_id,page_id,generation,manual_stop,active,lease_until)
        VALUES('${campaign}','${page}',1,true,true,now()+interval '90 seconds')`);
    await assert.rejects(claim(), /authorization rejected/);
    await db.exec("UPDATE horizontal_peer.campaign_gates SET manual_stop=false,cooldown_until=now()+interval '1 hour'");
    await assert.rejects(claim(), /authorization rejected/);
    await db.exec("UPDATE horizontal_peer.campaign_gates SET cooldown_until=NULL,lease_until=now()-interval '1 second'");
    await assert.rejects(claim(), /authorization rejected/);
    await db.exec("UPDATE horizontal_peer.campaign_gates SET lease_until=now()+interval '90 seconds',generation=999999");
    await assert.rejects(claim(), /authorization rejected/);
    await db.exec(`DELETE FROM horizontal_peer.campaign_gates;
        CREATE FUNCTION public.fail_peer() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'peer update interrupted'; END $$;
        CREATE TRIGGER fail_peer BEFORE UPDATE ON horizontal_peer.campaign_recipients
        FOR EACH ROW EXECUTE FUNCTION public.fail_peer();`);
    await assert.rejects(claim(2, due), /peer update interrupted/);
    assert.deepEqual(await processing(), [6,7,8].map(id));
    await db.exec('DROP TRIGGER fail_peer ON horizontal_peer.campaign_recipients; SET ROLE service_role');

    const batch = await claim(2, due);
    assert.deepEqual(batch.map(r => r.contact_id), [6,3].map(id));
    assert.equal(new Set(batch.map(r => r.claim_token)).size, 1);
    assert.equal((await query('SELECT FROM public.campaign_recipients WHERE claim_token=$1',
        [batch[0].claim_token])).length, 2);
    assert.deepEqual(batch[1], {contact_id:id(3), contact_psid:'3', contact_name:'test3',
        contact_best_hour:3, claim_token:batch[0].claim_token});
    assert.deepEqual(await processing(), [3,6,7,8].map(id));
    assert.deepEqual((await claim(25, due)).map(r => r.contact_id), [2,1].map(id));
    assert.deepEqual(await claim(25, due), []);
    assert.deepEqual((await claim(25, due, true)).map(r => r.contact_id), [id(4)]);
    assert.deepEqual((await claim(25, due, true, '1 minute')).map(r => r.contact_id), [id(7)]);
    await db.exec(`RESET ROLE; UPDATE public.campaigns SET status='scheduled',is_loop=true,loop_status='active'`);
    assert.deepEqual(await query('SELECT FROM horizontal.campaign_gates UNION ALL SELECT FROM horizontal_peer.campaign_gates'), []);
    await assert.rejects(db.exec(`INSERT INTO horizontal_peer.claim_batch(campaign_id,page_id,generation,
        authorized_until,token,batch_size,include_unscheduled,stale_before,selected)
        SELECT campaign_id,page_id,generation,clock_timestamp()+interval '30 seconds',gen_random_uuid(),25,true,
            now()-interval '10 minutes',ARRAY['${id(5)}'::uuid] FROM horizontal_peer.claim_fences`), /authorization rejected/);
    assert.deepEqual(await claim(), []); // another Page worker still active
    await db.exec("UPDATE public.pages SET campaign_delivery_lease_until=NULL; UPDATE public.campaigns SET loop_status='stopped'");
    assert.deepEqual(await claim(), []);
    await db.exec("UPDATE public.campaigns SET loop_status='active'");
    assert.deepEqual(await claim(25, due), []);
    assert.deepEqual((await query('SELECT * FROM public.claim_campaign_recipients($1)', [campaign])).map(r => r.contact_id), [id(5)]);
    assert.deepEqual(await claim(), []);
    assert.deepEqual(await processing(), [1,2,3,4,5,6,7,8].map(id));
    console.log('PASS globally ordered batch claims, shared token, leases, Stops, loops, permissions and peer rollback');
} catch (error) {
    console.error(error.message, error.where, error.stack?.split('\n').filter(line => line.includes('test-claims')));
    process.exitCode = 1;
} finally {
    await db.close();
}
