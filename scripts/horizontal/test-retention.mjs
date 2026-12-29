// Offline synthetic retention checks against two owner schemas.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { horizontalBucket } from '../../src/lib/shards/horizontal.mjs';

const require = createRequire(resolve(process.env.TOKKO_TEST_TOOLS || 'outputs/campaign-scale-tools/package.json'));
const { PGlite } = require('@electric-sql/pglite');
const db = await PGlite.create();
const sql = name => readFileSync(new URL('../../database/horizontal/' + name + '.sql', import.meta.url), 'utf8');
const one = async text => (await db.query(text)).rows[0].v;
const page = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const slot = horizontalBucket(page, 'remote');
const clean = n => one(`SELECT public.cleanup_terminal_campaign_recipients('1 day',${n}) v`);
const pack = n => one(`SELECT app_private.pack_campaign_messages(${n}) v`);
try {
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE SCHEMA app_private;
        CREATE TABLE public.pages(id uuid PRIMARY KEY);
        CREATE TABLE public.users(id uuid PRIMARY KEY);
        CREATE TABLE public.campaigns(id uuid PRIMARY KEY,page_id uuid,status text,is_loop boolean DEFAULT false,
            completed_at timestamptz,updated_at timestamptz,created_at timestamptz,recipient_history_purged_at timestamptz);
        CREATE TABLE public.tokko_insight_settings(page_id uuid PRIMARY KEY,started_at timestamptz,returning_after_days int);
        INSERT INTO public.tokko_insight_settings VALUES('${page}',now()-interval '1 year',30);
        INSERT INTO public.pages VALUES('${page}');`);
    for (const schema of ['horizontal','horizontal_peer']) {
        for (const file of ['bootstrap','relations','store','visible']) {
            await db.exec(sql(file).replace(/\bhorizontal\b/g,schema));
        }
    }
    const history = sql('../migration_compact_message_history');
    await db.exec(history.slice(history.indexOf('CREATE TABLE app_private.campaign_message_blocks'),
        history.indexOf('-- Prefer a recent write')));
    await db.exec(sql('coordinator') + sql('compat'));
    await db.exec(`
        INSERT INTO horizontal.owners(bucket,node,epoch,state)
            SELECT n,CASE WHEN n=${slot} THEN 'db2' ELSE 'primary' END,1,'ready' FROM generate_series(0,4095)n;
        INSERT INTO horizontal.buckets SELECT bucket,epoch,true FROM horizontal.owners WHERE node='primary';
        INSERT INTO horizontal_peer.buckets VALUES(${slot},1,true);
        INSERT INTO horizontal.contacts(page_id,psid,bucket) VALUES('${page}','local',horizontal.bucket_for('${page}','local'));
        INSERT INTO horizontal_peer.contacts(page_id,psid,bucket) VALUES('${page}','remote',${slot});
    `);
    await db.exec(sql('insights-coordinator'));
    const [owner,coordinator]=sql('mutations').split('-- COORDINATOR ONLY');
    await db.exec(owner+owner.replace(/\bhorizontal\b/g,'horizontal_peer')+coordinator);
    await db.exec(sql('retention'));
    await db.exec('CREATE TABLE app_private.database_maintenance_config(id int PRIMARY KEY,delete_batch_size int); INSERT INTO app_private.database_maintenance_config VALUES(1,128);');
    const patch=sql('inquiry-maintenance').split('END $guard$;')[1].split('-- CREATE OR REPLACE preserves')[0];
    await db.exec(patch);
    assert.equal(await one('SELECT delete_batch_size v FROM app_private.database_maintenance_config'),16);
    assert.equal(await one('SELECT public.cleanup_tokko_inquiry_events() v'),0);
    await assert.rejects(one('SELECT public.cleanup_orphan_tokko_inquiry_events(NULL) v'),/Invalid orphan/);
    await db.exec(`
        INSERT INTO public.campaigns(id,page_id,status,is_loop,completed_at)
            SELECT md5(n)::uuid,'${page}',CASE WHEN n='stop' THEN 'draft' ELSE 'completed' END,n='loop',
                CASE WHEN n='young' THEN now() ELSE now()-interval '3 days' END
            FROM unnest(ARRAY['done','stop','young','loop','queued','held']) n;
        INSERT INTO horizontal.campaign_recipients(campaign_id,contact_id,status,claim_token,claimed_at)
            SELECT c.id,p.id,CASE WHEN c.id=md5('queued')::uuid THEN 'pending'
                WHEN c.id=md5('held')::uuid THEN 'processing' ELSE 'sent' END,
                CASE WHEN c.id=md5('held')::uuid THEN gen_random_uuid() END,
                CASE WHEN c.id=md5('held')::uuid THEN now()-interval '1 day' END
            FROM public.campaigns c CROSS JOIN horizontal.contacts p;
        INSERT INTO horizontal_peer.campaign_recipients(campaign_id,contact_id,status)
            SELECT md5('done')::uuid,id,'failed' FROM horizontal_peer.contacts;
        INSERT INTO horizontal_peer.campaign_delivery_failures(campaign_id,contact_id,error_message)
            SELECT campaign_id,contact_id,'failed' FROM horizontal_peer.campaign_recipients;
        INSERT INTO horizontal.campaign_delivery_failures(campaign_id,contact_id,error_message)
            SELECT campaign_id,contact_id,'held' FROM horizontal.campaign_recipients WHERE status='processing';
    `);
    await assert.rejects(clean('NULL'), /Invalid recipient/);
    await assert.rejects(one("SELECT public.cleanup_terminal_campaign_recipients('23 hours') v"), /Invalid recipient/);
    assert.equal(await clean(2), 2);
    assert.equal(await one('SELECT count(*)::int v FROM public.campaigns WHERE recipient_history_purged_at IS NOT NULL'), 0);
    assert.equal(await clean(2), 1);
    assert.equal(await clean(2), 0);
    assert.equal(await one("SELECT id=md5('done')::uuid v FROM public.campaigns WHERE recipient_history_purged_at IS NOT NULL"), true);
    assert.equal(await one('SELECT count(*)::int v FROM public.campaign_recipients'), 5);
    assert.equal(await one('SELECT count(*)::int v FROM public.campaign_delivery_failures'), 1);

    await db.exec(`
        INSERT INTO horizontal.outbound_message_events(page_id,contact_id,message_id,source_type,created_at)
            SELECT page_id,id,'recent','campaign',now() FROM horizontal.contacts;
        INSERT INTO horizontal_peer.outbound_message_events(page_id,contact_id,message_id,source_type,created_at)
            SELECT page_id,id,'bulk-'||n,'campaign',date_trunc('hour',now())-interval '2 hours'
            FROM horizontal_peer.contacts CROSS JOIN generate_series(1,10000)n
            WHERE app_private.message_bucket(app_private.message_key('bulk-'||n))%16=0 LIMIT 41;
        INSERT INTO horizontal.outbound_message_events(page_id,contact_id,message_id,source_type,created_at)
            SELECT page_id,id,'older','campaign',now()-interval '31 days' FROM horizontal.contacts;
        INSERT INTO horizontal.page_outbound_events(page_id,message_id,source_type,created_at)
            VALUES('${page}','manual','manual',now()-interval '31 days');
    `);
    await db.exec('BEGIN');
    assert.equal(await pack(2), 2);
    await db.exec('ROLLBACK');
    assert.equal(await one('SELECT count(*)::int v FROM public.outbound_message_events'), 44);
    assert.equal(await pack(42), 42);
    assert.equal(await one('SELECT count(*)::int v FROM app_private.campaign_message_blocks'), 3);
    assert.equal(await one('SELECT max(cardinality(message_keys)) v FROM app_private.campaign_message_blocks'), 40);
    assert.equal(await one(`SELECT count(*)::int v FROM app_private.campaign_message_blocks b
        CROSS JOIN LATERAL unnest(b.message_keys,b.contact_keys) AS pair(k,ck)
        JOIN generate_series(1,10000)n ON pair.k=app_private.message_key('bulk-'||n)
        CROSS JOIN horizontal_peer.contacts c WHERE pair.ck=app_private.message_key(c.id::text||':bulk-'||n)`), 41);
    await db.exec(`
        INSERT INTO horizontal.tokko_inquiry_events(id,page_id,contact_id,message_digest,kind,source,
            occurred_at,time_basis,returning_after_days)
            SELECT 1,page_id,id,sha256('orphan'),'outbound','manual',now()-interval '120 days','provider',30 FROM horizontal.contacts;
        INSERT INTO horizontal_peer.tokko_inquiry_events(id,page_id,contact_id,message_digest,kind,stage,source,
            occurred_at,time_basis,returning_after_days)
            SELECT n,page_id,id,sha256(convert_to(n::text,'UTF8')),kind,CASE WHEN n=4 THEN 'qualified' END,
                'messenger',now()-interval '120 days','provider',30
            FROM horizontal_peer.contacts CROSS JOIN (VALUES (2,'inbound'),(3,'outbound'),(4,'stage')) v(n,kind);
        UPDATE horizontal.owners SET state='moving',destination='primary' WHERE bucket=${slot};
    `);
    await assert.rejects(pack(100), /ownership transition/);
    await db.exec(`UPDATE horizontal.owners SET state='ready',destination=NULL WHERE bucket=${slot};`);
    for (const role of ['anon','authenticated']) {
        await db.exec('SET ROLE '+role);
        await assert.rejects(clean(1), /permission denied/);
        await assert.rejects(one('SELECT public.cleanup_tokko_inquiry_events() v'), /permission denied/);
        await assert.rejects(one('SELECT public.cleanup_outbound_message_events() v'), /permission denied/);
        await db.exec('RESET ROLE');
    }
    await db.exec('SET ROLE service_role');
    await assert.rejects(pack(1), /permission denied/);
    await assert.rejects(one("SELECT public.cleanup_tokko_inquiry_events('13 days') v"), /Invalid inquiry/);
    await assert.rejects(one("SELECT public.cleanup_outbound_message_events('6 days') v"), /Invalid attribution/);
    assert.equal(await one('SELECT public.cleanup_tokko_inquiry_events() v'), 1);
    assert.equal(await one('SELECT public.cleanup_outbound_message_events() v'), 2);
    assert.equal(await one('SELECT public.cleanup_outbound_message_events() v'), 0);
    assert.deepEqual(await one('SELECT array_agg(id::int ORDER BY id) v FROM public.tokko_inquiry_events'), [2,3,4]);
    await db.exec('RESET ROLE');
    await db.exec(`INSERT INTO horizontal.tokko_inquiry_events(id,page_id,contact_id,message_digest,kind,source,
        occurred_at,time_basis,returning_after_days)
        SELECT n,page_id,id,sha256(convert_to(n::text,'UTF8')),'outbound','messenger',
            now()-age_days*interval '1 day','provider',30
        FROM horizontal.contacts CROSS JOIN (VALUES (3,15),(5,1)) v(n,age_days)`);
    assert.equal(await one('SELECT public.cleanup_orphan_tokko_inquiry_events() v'),1);
    assert.equal(await one('SELECT public.cleanup_orphan_tokko_inquiry_events() v'),0);
    assert.deepEqual(await one('SELECT array_agg(id::int ORDER BY id) v FROM public.tokko_inquiry_events'), [2,3,4,5]);
    assert.equal(await one("SELECT count(*)=1 AND bool_and(message_id='recent') v FROM public.outbound_message_events"), true);
    console.log('PASS bounded two-owner retention, protected queues, paired packed attribution, episode anchors and grants');
} catch (error) {
    console.error(error.message, error.where, error.stack?.split('\n').filter(line => line.includes('test-retention')));
    process.exitCode = 1;
} finally {
    await db.close();
}
