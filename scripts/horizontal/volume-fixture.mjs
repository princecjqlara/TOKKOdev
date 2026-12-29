// Called only from the isolated loopback FDW fixture. Use a separate Page
// and synthetic keys so the small concurrent-claims fixture remains intact.
import assert from 'node:assert/strict';
import { moveBucket } from './move.mjs';

export async function checkVolume(main,peer,coordinator,online=false){
    const page='eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
    const campaign=online?'eeeeeeee-cccc-cccc-cccc-cccccccccccc':'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    const total=294510;
    const clients=new Map([['primary',main],['db2',peer]]);
    for(const db of [main,peer,coordinator]){
        const {rows:[scope]}=await db.query('SELECT current_database() name,host(inet_server_addr()) ip');
        assert.match(scope.name,/^synthetic_[0-9a-f]{12}_(primary|db2)$/);
        assert.equal(scope.ip,'127.0.0.1');
        await db.query("SET statement_timeout='240s';SET work_mem='8MB';SET max_parallel_workers_per_gather=0");
    }
    await main.query(`INSERT INTO public.pages(id) VALUES('${page}');
        INSERT INTO public.campaigns(id,page_id,status,is_loop) VALUES('${campaign}','${page}','draft',false)`);
    const sizes=[];
    if(online)await main.query(`INSERT INTO public.tags VALUES('${campaign}','${page}','page','${page}')`);
    for(const db of clients.values()){
        await db.query(`CREATE TEMP TABLE samples AS
            SELECT n,md5('contact-'||n)::uuid id,'volume-'||n psid,b.bucket
            FROM generate_series(1,${total}) n JOIN horizontal.buckets b
                ON b.bucket=horizontal.bucket_for('${page}','volume-'||n) AND b.active;
            INSERT INTO horizontal.contacts(id,page_id,psid,name,bucket,interaction_count)
                SELECT id,'${page}',psid,'Generated '||n||repeat('x',${online&&db===main?64:0}),bucket,1 FROM samples;
            INSERT INTO horizontal.campaign_recipients(campaign_id,contact_id)
                SELECT '${campaign}',id FROM samples WHERE n<=81370;
            INSERT INTO horizontal.contact_tags(contact_id,tag_id)
                SELECT id,'${campaign}' FROM samples WHERE n<=50601;
            INSERT INTO horizontal.campaign_delivery_failures(campaign_id,contact_id,error_message)
                SELECT '${campaign}',id,'synthetic failure' FROM samples WHERE n BETWEEN 81371 AND 136768;
            INSERT INTO horizontal.tokko_inquiry_events(id,page_id,contact_id,message_digest,
                kind,source,occurred_at,time_basis,returning_after_days) OVERRIDING SYSTEM VALUE
                SELECT v.i,'${page}',s.id,sha256(v.i::text::bytea),'inbound','messenger',now(),'provider',30
                FROM samples s CROSS JOIN LATERAL (VALUES(s.n),(s.n+${total})) v(i) WHERE v.i<=368331;
            DROP TABLE samples;
            ANALYZE horizontal.contacts; ANALYZE horizontal.campaign_recipients;
            ANALYZE horizontal.tokko_inquiry_events;`);
        sizes.push((await db.query('SELECT count(*)::int n FROM horizontal.contacts WHERE page_id=$1',[page])).rows[0].n);
    }
    assert.equal(sizes[0]+sizes[1],total);
    assert(Math.abs(sizes[0]-sizes[1])<total*.02);
    const verify=async()=>{
        const {rows:[counts]}=await main.query(`SELECT
            (SELECT count(*)::int FROM public.contacts WHERE page_id=$1) contacts,
            (SELECT count(DISTINCT psid)::int FROM public.contacts WHERE page_id=$1) identities,
            (SELECT count(*)::int FROM public.campaign_recipients WHERE campaign_id=$2 AND status='pending') queued,
            (SELECT count(*)::int FROM public.tokko_inquiry_events WHERE page_id=$1) events,
            (SELECT count(*)::int FROM public.contact_tags WHERE tag_id=$2) tags,
            (SELECT count(*)::int FROM public.campaign_delivery_failures WHERE campaign_id=$2) failures`,[page,campaign]);
        assert.deepEqual(counts,{contacts:total,identities:total,queued:81370,events:368331,tags:50601,failures:55398});
    };
    await verify();
    const {rows:[source]}=await main.query(online?
        'SELECT bucket FROM horizontal.online_candidates(350000000,299999999) LIMIT 1':
        `SELECT c.bucket,b.epoch FROM horizontal.contacts c
        JOIN horizontal.buckets b USING(bucket) WHERE page_id=$1
        GROUP BY c.bucket,b.epoch ORDER BY count(*) DESC LIMIT 1`,online?[]:[page]);
    const sample=await main.query('SELECT id,page_id,psid FROM horizontal.contacts WHERE page_id=$1 AND bucket=$2',[page,source.bucket]);
    if(online){
        await main.query('UPDATE horizontal.fake_size SET n=350000000; UPDATE horizontal.online_control SET enabled=true');
        await peer.query('UPDATE horizontal.fake_size SET n=299999999');
        await coordinator.query('CALL horizontal.online_tick()');
        const {rows:[control]}=await main.query('SELECT outcome,slot FROM horizontal.online_control');
        assert.deepEqual(control,{outcome:'moved',slot:source.bucket});
        assert.equal((await main.query('SELECT public.tokko_horizontal_page_count($1)::int n',[page])).rows[0].n,total);
    }else await moveBucket(coordinator,clients,{bucket:source.bucket,node:'primary',epoch:Number(source.epoch),destination:'db2'});
    const {rows:[response]}=await main.query('SELECT public.tokko_horizontal_upsert_contacts($1,$2,false) data',
        [page,JSON.stringify(sample.rows.map(({page_id,psid})=>({page_id,psid})))]);
    assert.deepEqual(response.data.map(x=>x.id).sort(),sample.rows.map(x=>x.id).sort());
    assert.equal((await main.query('SELECT FROM horizontal.contacts WHERE bucket=$1',[source.bucket])).rowCount,0);
    await verify();
    console.log('PASS production-count synthetic data and resync', {sizes,moved:sample.rowCount,queued:81370,events:368331});
}
