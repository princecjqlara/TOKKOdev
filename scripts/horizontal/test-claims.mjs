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
const [mutate,mutateCoordinator]=sql('mutations').split('-- COORDINATOR ONLY');
const query = async (text, args = []) => (await db.query(text, args)).rows;
const page = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const other = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const campaign = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const id = n => '00000000-0000-0000-0000-' + String(n).padStart(12, '0');
const worker=id(1000);
const gateway=async (size=25,due=null,unscheduled=false,leaseOwner=worker)=>
    (await query('SELECT public.tokko_horizontal_claim_campaign_slice($1,$2,$3,$4,$5) response',
        [campaign,leaseOwner,size,due,unscheduled]))[0].response;
const claim=async (...args)=>(await gateway(...args)).batch;
const loop=async (at=null)=>query('SELECT * FROM public.claim_campaign_recipients($1,25,$2)',[campaign,at]);
const dispatch=async (token,ids,leaseOwner=worker)=>
    (await query('SELECT public.tokko_horizontal_check_dispatch($1,$2,$3,$4) ok',[campaign,leaseOwner,token,ids]))[0].ok;
const key=n=>({recipient:String(n).padStart(64,'0'),message:String(n).padStart(64,'a')});
const once=async (token,ids,keys,cid=campaign)=>
    (await query('SELECT public.tokko_horizontal_check_dispatch_once($1,$2,$3,$4,$5,$6) ok',
        [cid,worker,token,ids,JSON.stringify(keys),id(800)]))[0].ok;
const releaseUnsent=(token,ids,attempt)=>query('SELECT public.tokko_horizontal_release_unsent($1,$2,$3,$4) n',
    [campaign,token,ids,attempt]);
const migration=readFileSync(new URL('../../database/migration_bulk_recipient_guard.sql',import.meta.url),'utf8');
const due = '2026-04-01T00:00:00Z';
const activate = `UPDATE public.pages SET campaign_delivery_owner='${worker}',
    campaign_delivery_lease_until=now()+interval '10 minutes',campaign_delivery_cooldown_until=NULL`;
const processing = async () => (await query(`SELECT contact_id FROM public.campaign_recipients
    WHERE status='processing' ORDER BY contact_id`)).map(r => r.contact_id);
try {
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE SCHEMA app_private;
        CREATE TABLE public.pages(id uuid PRIMARY KEY,campaign_delivery_owner uuid,
            campaign_delivery_lease_until timestamptz,campaign_delivery_cooldown_until timestamptz);
        CREATE TABLE public.campaigns(id uuid PRIMARY KEY,page_id uuid,status text,
            next_attempt_at timestamptz,is_loop boolean,loop_status text,recurrence text DEFAULT 'none',
            sent_count integer DEFAULT 0,failed_count integer DEFAULT 0,failure_counts jsonb DEFAULT '{}',updated_at timestamptz);
        CREATE FUNCTION app_private.classify_delivery_failure(text) RETURNS text LANGUAGE sql AS $$ SELECT 'unknown'::text $$;
        INSERT INTO public.pages(id) VALUES('${page}');
        INSERT INTO public.campaigns VALUES('${campaign}','${page}','sending',NULL,false,'stopped');`);
    for (const schema of ['horizontal','horizontal_peer']) {
        for (const part of [...['bootstrap','relations','store','queue','visible','recipient-owner'].map(sql), owner,mutate]) {
            await db.exec(part.replace(/\bhorizontal\b/g, schema));
        }
    }
    await db.exec(`CREATE FUNCTION public.tokko_claim_campaign_slice(uuid,integer,timestamptz,boolean)
        RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;
        GRANT EXECUTE ON FUNCTION public.tokko_claim_campaign_slice(uuid,integer,timestamptz,boolean) TO service_role;`);
    await db.exec(sql('coordinator') + sql('compat') + sql('recipient-coordinator') + coordinator + mutateCoordinator);
    await db.exec(`CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
        CREATE TABLE horizontal.routing_migrations(version text PRIMARY KEY);
        INSERT INTO app_private.schema_migrations VALUES ('20261230_004','fixture');
        INSERT INTO horizontal.routing_migrations VALUES ('20261229_013');`);
    await db.exec('BEGIN;'+migration+'ROLLBACK;');
    assert.equal((await query("SELECT to_regclass('app_private.bulk_deliveries') AS t"))[0].t,null);
    await db.exec('BEGIN;'+migration+'COMMIT;');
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
        await assert.rejects(dispatch(worker,[id(1)]), /permission denied/);
        await assert.rejects(once(worker,[id(1)],[key(1)]), /permission denied/);
        await assert.rejects(releaseUnsent(worker,[id(1)],id(800)), /permission denied/);
        await db.exec('RESET ROLE');
    }
    await db.exec('SET ROLE service_role');
    await assert.rejects(query('INSERT INTO horizontal_peer.claim_batch DEFAULT VALUES'), /permission denied/);
    await assert.rejects(query("SELECT public.tokko_claim_campaign_slice($1,1,NULL,false)",[campaign]),/permission denied/);
    await assert.rejects(query("SELECT * FROM horizontal.claim_recipients($1,$2)",[campaign,worker]),/permission denied/);
    await assert.rejects(gateway(1,null,false,null),/Missing Page lease/);
    assert.deepEqual(await gateway(),{status:'deferred',batch:[]});
    await db.exec(`RESET ROLE; ${activate}; SET ROLE service_role`);
    assert.deepEqual(await gateway(1,null,false,other),{status:'deferred',batch:[]});
    assert.deepEqual(await loop(),[]); // no normal claims through the loop API
    await assert.rejects(claim(501), /p_batch_size/);
    await assert.rejects(claim(null), /p_batch_size/);
    for (const interval of ['59 seconds','61 minutes']) await assert.rejects(
        query('SELECT * FROM public.claim_campaign_recipients($1,10,NULL,false,$2)',[campaign,interval]), /p_lease/);
    await db.exec("RESET ROLE; UPDATE public.pages SET campaign_delivery_lease_until=now()-interval '1 second'");
    assert.deepEqual(await gateway(),{status:'deferred',batch:[]});
    await db.exec(`${activate}; UPDATE public.campaigns SET status='draft'`);
    assert.deepEqual(await gateway(),{status:'draft',batch:[]});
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
    const token=batch[0].claim_token;
    const pair=[6,3].map(id);
    await assert.rejects(query('SELECT * FROM app_private.bulk_deliveries'),/permission denied/);
    assert.equal(await once(token,pair,[key(6)]),false);
    assert.equal(await once(token,pair,[key(6),{}]),false);
    assert.equal(await once(other,pair,[key(6),key(3)]),false);
    const duplicate=e=>e.code==='TKDUP';
    await assert.rejects(once(token,pair,[key(6),key(6)]),duplicate);
    // The rejected group must have rolled back both holds.
    assert.equal(await once(token,pair,[key(6),key(3)]),true);
    await assert.rejects(once(token,pair,[key(6),key(3)]),duplicate);
    assert.deepEqual(await releaseUnsent(token,pair,id(801)),[{n:0}]);
    // Later parts recheck the same lease without starting a second delivery.
    assert.equal(await dispatch(token,pair),true);
    assert.equal(await dispatch(token,pair,other),false);
    assert.equal(await dispatch(other,pair),false);
    assert.equal(await dispatch(token,[id(6),id(6)]),false);
    assert.equal(await dispatch(token,[id(1),id(6)]),false);
    await db.exec("RESET ROLE; UPDATE public.campaigns SET status='draft'");
    assert.equal(await dispatch(token,pair),false);
    await db.exec("UPDATE public.campaigns SET status='sending'; UPDATE public.pages SET campaign_delivery_cooldown_until=now()+interval '1 hour'");
    assert.equal(await dispatch(token,pair),false);
    await db.exec(`${activate}; UPDATE public.pages SET campaign_delivery_owner=gen_random_uuid()`);
    assert.equal(await dispatch(token,pair),false);
    await db.exec(`${activate}; SET ROLE service_role`);
    assert.equal((await query('SELECT FROM public.campaign_recipients WHERE claim_token=$1',
        [batch[0].claim_token])).length, 2);
    assert.deepEqual(batch[1], {contact_id:id(3), contact_psid:'3', contact_name:'test3',
        contact_best_hour:3, claim_token:batch[0].claim_token});
    assert.deepEqual(await processing(), [3,6,7,8].map(id));
    assert.deepEqual((await claim(25, due)).map(r => r.contact_id), [2,1].map(id));
    assert.deepEqual(await claim(25, due), []);
    assert.deepEqual((await claim(25, due, true)).map(r => r.contact_id), [id(4)]);
    await db.exec("RESET ROLE; UPDATE horizontal.campaign_recipients SET claimed_at=now()-interval '11 minutes' WHERE contact_id='"+id(7)+"'");
    assert.deepEqual((await claim(25, due, true)).map(r => r.contact_id), [id(7)]);
    await db.exec(`RESET ROLE; UPDATE public.campaigns SET status='scheduled',is_loop=true,loop_status='active'`);
    assert.deepEqual(await query('SELECT FROM horizontal.campaign_gates UNION ALL SELECT FROM horizontal_peer.campaign_gates'), []);
    await assert.rejects(db.exec(`INSERT INTO horizontal_peer.claim_batch(campaign_id,page_id,generation,
        authorized_until,token,batch_size,include_unscheduled,stale_before,selected)
        SELECT campaign_id,page_id,generation,clock_timestamp()+interval '30 seconds',gen_random_uuid(),25,true,
            now()-interval '10 minutes',ARRAY['${id(5)}'::uuid] FROM horizontal_peer.claim_fences`), /authorization rejected/);
    assert.deepEqual(await loop(), []); // another Page worker still active
    await db.exec("UPDATE public.pages SET campaign_delivery_lease_until=NULL; UPDATE public.campaigns SET loop_status='stopped'");
    assert.deepEqual(await loop(), []);
    await db.exec("UPDATE public.campaigns SET loop_status='active'");
    assert.deepEqual(await loop(due), []);
    assert.deepEqual((await query('SELECT * FROM public.claim_campaign_recipients($1)', [campaign])).map(r => r.contact_id), [id(5)]);
    assert.deepEqual(await loop(), []);
    assert.deepEqual(await processing(), [1,2,3,4,5,6,7,8].map(id));
    // Simulate a worker disappearing after dispatch. Neither owner may
    // reclaim its unknown result, even when a new Page lease is acquired.
    await db.exec(`UPDATE public.campaigns SET status='sending',is_loop=false; ${activate};
        UPDATE public.campaign_recipients SET claimed_at=now()-interval '20 minutes' WHERE claim_token='${token}'`);
    const holds=async ()=>(await query('SELECT count(*)::int n FROM horizontal.dispatch_holds'))[0].n;
    assert.equal(await holds(),2);
    assert.deepEqual(await claim(),[]);
    const release=(t,ids)=>query('SELECT public.tokko_horizontal_release_campaign_claims($1,$2,$3) n',[campaign,t,ids]);
    await assert.rejects(release(other,pair),/Claim changed/);
    assert.equal(await holds(),2);
    await db.exec("UPDATE public.campaigns SET status='draft';SET ROLE service_role");
    const finish=()=>query('SELECT public.finish_campaign_recipient_batch($1,$2,$3) n',
        [campaign,token,JSON.stringify([{contact_id:id(3),success:true}])]);
    assert.deepEqual(await finish(),[{n:1}]);
    assert.deepEqual(await finish(),[{n:1}]);
    await db.exec("RESET ROLE");
    assert.equal(await holds(),1);
    assert.deepEqual(await query('SELECT sent_count,status FROM public.campaigns'),[{sent_count:1,status:'draft'}]);
    assert.deepEqual(await releaseUnsent(token,[id(6)],id(800)),[{n:1}]);
    assert.deepEqual(await release(token,[id(6)]),[{n:1}]);
    assert.equal(await holds(),0);
    assert.deepEqual(await query('SELECT finalized_at IS NOT NULL AS settled FROM app_private.bulk_deliveries'),[{settled:true}]);
    assert.deepEqual(await claim(),[]);
    await db.exec("UPDATE public.campaigns SET status='sending'");
    const resumed=await claim();
    assert.deepEqual(resumed.map(c=>c.contact_id),[id(6)]);
    assert.notEqual(resumed[0].claim_token,token);
    await assert.rejects(release(token,[id(6)]),/Claim changed/);
    const fresh=resumed[0].claim_token;
    await assert.rejects(once(fresh,[id(6)],[{...key(3),message:key(7).message}]),duplicate);
    assert.equal(await once(fresh,[id(6)],[key(6)]),true);
    const next=id(222);
    await db.exec(`INSERT INTO public.campaigns(id,page_id,status,is_loop) VALUES('${next}','${page}','sending',false);
        INSERT INTO horizontal.campaign_recipients(campaign_id,contact_id,status,claim_token,claimed_at)
        VALUES('${next}','${id(3)}','processing','${other}',now()),('${next}','${id(1)}','processing','${other}',now())`);
    await assert.rejects(once(other,[id(3)],[key(3)],next),duplicate);
    await assert.rejects(once(other,[id(1),id(3)],[key(1),key(3)],next),duplicate);
    assert.equal(await holds(),1);
    assert.equal(await once(other,[id(1)],[key(1)],next),true);
    assert.deepEqual(await query('SELECT public.tokko_horizontal_release_unsent($1,$2,$3,$4) n',
        [next,other,[id(1),id(3)],id(801)]),[{n:1}]);
    assert.equal(await holds(),2);
    await db.exec(`UPDATE horizontal.campaign_recipients SET status='processing',claim_token='${other}',claimed_at=now()
        WHERE campaign_id='${next}' AND contact_id='${id(3)}'`);
    await db.exec("UPDATE app_private.bulk_deliveries SET finalized_at=now()-interval '11 minutes' WHERE finalized_at IS NOT NULL");
    // Time alone never releases an uncertain send, even on another campaign.
    await assert.rejects(once(other,[id(3)],[key(6)],next),duplicate);
    assert.equal(await once(other,[id(3)],[key(3)],next),true);
    assert.equal(await holds(),3);
    console.log('PASS globally ordered claims, exact leases, Stops, dispatch holds, receipt replay, release, loops and peer rollback');
} catch (error) {
    console.error(error.message, error.where, error.stack?.split('\n').filter(line => line.includes('test-claims')));
    process.exitCode = 1;
} finally {
    await db.close();
}
