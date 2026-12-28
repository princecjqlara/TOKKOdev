// Offline test. No campaign worker, provider or external connection.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {settleReceipts} from './receipts.mjs';
const require=createRequire(resolve('outputs/campaign-scale-tools/package.json'));
const {PGlite}=require('@electric-sql/pglite');
const db=await PGlite.create();
const query=async (sql,args=[]) => (await db.query(sql,args)).rows;
const one=async (sql,args=[]) => (await query(sql,args))[0].v;
const campaign='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const page='bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const other='cccccccc-cccc-cccc-cccc-cccccccccccc';
const slot=(id,psid) => parseInt(createHash('md5').update(id+':'+psid).digest('hex').slice(0,3),16);
const bucket=slot(page,'1');
const key=[campaign,page,1,bucket,7];
const claim=(values=key,limit=25)=>query('SELECT * FROM horizontal.claim_queue($1,$2,$3,$4,$5,$6)',[...values,limit]);
const lease=(row,values=key)=>[...values,row.contact_id,row.claim_token];
const begin=params=>one('SELECT horizontal.begin_delivery($1,$2,$3,$4,$5,$6,$7) v',params);
const finish=(params,result,error=null,diagnostic=null,retryAt=null,messageId=null)=>
    one('SELECT horizontal.finish_queue($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) v',
        [...params,result,error,diagnostic,retryAt,messageId]);
const gate=(gen,active=true,stop=false,cooldown=null,seconds=80,owner=page)=>
    one("SELECT horizontal.refresh_gate($1,$2,$3,$4,$5,$6,clock_timestamp()+$7*interval '1 second') v",
        [campaign,owner,gen,active,stop,cooldown,seconds]);
const move=()=>query('UPDATE horizontal.buckets SET epoch=epoch+1 WHERE bucket=$1',[bucket]);
const recover=()=>one('SELECT horizontal.recover_queue($1,7) v',[bucket]);
const ack=row=>one('SELECT horizontal.ack_receipt($1) v',[row.claim_token]);
const past="clock_timestamp()-interval '1 hour'";
const future=()=>new Date(Date.now()+3600000).toISOString();
try {
    for (const file of ['bootstrap','relations','store','queue','coordinator']) {
        await db.exec(readFileSync(new URL('../../database/horizontal/'+file+'.sql',import.meta.url),'utf8'));
    }
    await query('INSERT INTO horizontal.buckets VALUES ($1,7,true),($2,7,true)',[bucket,(bucket+1)%4096]);
    // Include a real hash collision across Pages, a future job, and an imported claim.
    async function fixture(id,number,slotId) {
        const psids=[];
        for (let n=1;psids.length<number;n++) if (slot(id,String(n))===slotId) psids.push(String(n));
        for (const psid of psids) {
            await query(`WITH c AS (INSERT INTO horizontal.contacts(page_id,psid,bucket)
                    VALUES ($1,$2,$3) RETURNING id)
                INSERT INTO horizontal.campaign_recipients(campaign_id,contact_id) SELECT $4,id FROM c`,
                [id,psid,slotId,campaign]);
        }
        return psids;
    }
    const psids=await fixture(page,5,bucket);
    await fixture(page,1,(bucket+1)%4096);
    await fixture(other,1,bucket);
    await query(`UPDATE horizontal.campaign_recipients r SET scheduled_at=$1
        FROM horizontal.contacts c WHERE c.id=r.contact_id AND c.psid=$2 AND c.page_id=$3`,[future(),psids[3],page]);
    await query(`UPDATE horizontal.campaign_recipients r SET status='processing',claim_token=gen_random_uuid(),claimed_at=${past}
        FROM horizontal.contacts c WHERE c.id=r.contact_id AND c.psid=$1 AND c.page_id=$2`,[psids[4],page]);
    assert.deepEqual(await claim(),[]);
    await assert.rejects(gate(1,true,false,null,300),/two minutes/);
    assert.equal(await gate(1,true,false,null,-5),true);
    assert.deepEqual(await claim(),[]);
    assert.equal(await gate(1),true);
    assert.equal(await gate(2,true,false,null,80,other),false);
    for (const args of [[campaign,other,1,bucket,7],[campaign,page,2,bucket,7],[campaign,page,1,bucket,9]]) {
        assert.deepEqual(await claim(args),[]);
    }
    await assert.rejects(claim(key,null),/Invalid claim limit/);
    await assert.rejects(claim(key,501),/Invalid claim limit/);
    const [a,b]=await claim(key,2);
    const [c]=await claim();
    assert.deepEqual([a,b,c].map(r=>r.contact_psid).sort(),psids.slice(0,3).sort());
    assert.equal(new Set([a,b,c].map(r=>r.claim_token)).size,3);
    assert.deepEqual(await claim(),[]);
    await assert.rejects(move(),/Drain claims/);
    assert.equal(await finish(lease(a),'sent'),false);
    assert.equal(await begin(lease(a)),true);
    assert.equal(await begin(lease(a)),false);
    assert.equal(await gate(2,false,true),true);
    assert.equal(await gate(2),false);
    assert.equal(await gate(1),false);
    assert.equal(await begin(lease(b)),false);
    assert.deepEqual(await claim([campaign,page,2,bucket,7]),[]);
    await query(`UPDATE horizontal.queue_leases SET claim_until=${past}`);
    assert.equal(await recover(),2);
    assert.equal(await recover(),0);
    assert.equal(await begin(lease(b)),false);
    assert.equal(await finish(lease(a,[campaign,page,2,bucket,7]),'sent'),false);
    // A rejected write must roll back both the token deletion and receipt.
    await assert.rejects(finish(lease(a),'sent',null,null,null,''),/check constraint/);
    assert.equal(await one('SELECT count(*)::int v FROM horizontal.receipt_outbox'),0);
    for (let i=0;i<2;i++) assert.equal(await finish(lease(a),'sent',null,null,null,'mid.1'),true);
    assert.equal(await finish(lease(a),'failed'),false);
    assert.equal(await one("SELECT message_sent_count v FROM horizontal.campaign_recipients WHERE message_id='mid.1'"),1);
    assert.equal(await gate(3,false),true);
    assert.deepEqual(await claim([campaign,page,3,bucket,7]),[]);
    assert.equal(await gate(4,true,false,future()),true);
    assert.deepEqual(await claim([campaign,page,4,bucket,7]),[]);
    assert.equal(await gate(5),true);
    const current=[campaign,page,5,bucket,7];
    assert.deepEqual(await claim(current),[]);
    await query(`UPDATE horizontal.campaign_gates SET cooldown_until=${past}`);
    const claims=await claim(current);
    assert.equal(claims.length,2);
    const [d,e]=claims;
    assert.equal(await begin(lease({...d,claim_token:b.claim_token},current)),false);
    assert.equal(await begin(lease(d,current)),true);
    assert.equal(await finish(lease(d,current),'retry','backoff',null,future()),true);
    assert.deepEqual(await claim(current),[]);
    await query(`UPDATE horizontal.queue_leases SET claim_until=${past}`);
    const [f]=await claim(current);
    assert.equal(e.contact_id,f.contact_id);
    assert.notEqual(e.claim_token,f.claim_token);
    assert.equal(await begin(lease(e,current)),false);
    assert.equal(await begin(lease(f,current)),true);
    for (let i=0;i<2;i++) assert.equal(await finish(lease(f,current),'failed','example','{"kind":"unknown"}'),true);
    assert.equal(await one("SELECT attempt_count v FROM horizontal.campaign_delivery_failures WHERE diagnostic->>'kind'='unknown'"),1);
    assert.equal(await one("SELECT count(*)::int v FROM horizontal.campaign_recipients WHERE status='processing'"),1);
    await assert.rejects(move(),/Drain claims/);
    // Simulate settlement of the imported claim by its original owner.
    await query("UPDATE horizontal.campaign_recipients SET status='sent',claimed_at=NULL,claim_token=NULL WHERE status='processing'");
    await assert.rejects(move(),/Drain claims/);
    assert.equal(await one('SELECT count(*)::int v FROM horizontal.receipt_outbox'),3);
    await query('INSERT INTO horizontal.delivery_totals(campaign_id,page_id) VALUES($1,$2)',[campaign,page]);
    await assert.rejects(settleReceipts(db,db,async()=>{throw Error('lost reply');}),/lost reply/);
    assert.equal(await settleReceipts(db,db),3);
    assert.equal(await settleReceipts(db,db),0);
    assert.equal(await one('SELECT sent::int v FROM horizontal.delivery_totals'),1);
    assert.equal(await one('SELECT failed::int v FROM horizontal.delivery_totals'),1);
    for (const row of [a,d,f,a]) assert.equal(await ack(row),true);
    await move();
    assert.equal(await finish(lease(a),'sent',null,null,null,'mid.1'),true);
    await query(`UPDATE horizontal.campaign_recipients SET next_scheduled_at=${past} WHERE next_scheduled_at IS NOT NULL`);
    assert.deepEqual(await claim(current),[]);
    await query('UPDATE horizontal.buckets SET active=false WHERE bucket=$1',[bucket]);
    assert.deepEqual(await claim([campaign,page,5,bucket,8]),[]);
    console.log('PASS owner queue: gated claims, recovery, Stop, cooldown, dispatch, exact replay, fencing and receipt drain');
} finally { await db.close(); }
