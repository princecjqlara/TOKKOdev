// Offline. The peer schema emulates the FDW mapping with the real owner trigger.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { horizontalBucket } from '../../src/lib/shards/horizontal.mjs';

const require = createRequire(resolve(process.env.TOKKO_TEST_TOOLS || 'outputs/campaign-scale-tools/package.json'));
const { PGlite } = require('@electric-sql/pglite');
const db = await PGlite.create();
const sql = name => readFileSync(new URL('../../database/horizontal/' + name + '.sql', import.meta.url), 'utf8');
const one = async (q, params = []) => (await db.query(q, params)).rows[0].v;
const page = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const actor = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const slot = horizontalBucket(page, 'remote');
const collect = (id, events, scope = page) => one(
    'SELECT app_private.tokko_collect_inquiry_events($1,$2,$3,false) v', [scope, id, JSON.stringify(events)]);
const hour = (id, at, scope = page) => one('SELECT public.record_inbound_contact_hour($1,$2,$3) v', [scope,id,at]);
try {
    await db.exec(`
        CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE SCHEMA app_private;
        CREATE TABLE public.tokko_insight_settings(page_id uuid PRIMARY KEY,started_at timestamptz,
            returning_after_days integer DEFAULT 30);
        CREATE TABLE app_private.tokko_insight_config(started_at timestamptz);
        INSERT INTO app_private.tokko_insight_config VALUES('2023-01-01');
        CREATE FUNCTION app_private.campaign_message(uuid,text,uuid) RETURNS TABLE(actor_user_id uuid)
            LANGUAGE sql AS $$ SELECT '${actor}'::uuid WHERE $2 LIKE 'bulk%' $$;
    `);
    for (const node of ['horizontal','horizontal_peer']) {
        for (const file of ['bootstrap','relations','store','visible','insights']) {
            await db.exec(sql(file).replace(/\bhorizontal\b/g,node));
        }
    }
    await db.exec(sql('coordinator')+sql('compat'));
    await db.exec(`
        INSERT INTO horizontal.owners(bucket,node,epoch,state)
            SELECT i,CASE WHEN i=${slot} THEN 'db2' ELSE 'primary' END,1,'ready' FROM generate_series(0,4095) i;
        INSERT INTO horizontal.buckets SELECT bucket,epoch,true FROM horizontal.owners WHERE node='primary';
        INSERT INTO horizontal_peer.buckets VALUES(${slot},1,true);
        ALTER TABLE horizontal.tokko_inquiry_events ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY;
        INSERT INTO horizontal.contacts(page_id,psid,bucket)
            VALUES('${page}','local',horizontal.bucket_for('${page}','local'));
        INSERT INTO horizontal_peer.contacts(page_id,psid,bucket) VALUES('${page}','remote',${slot});
        INSERT INTO horizontal_peer.tokko_inquiry_events(id,page_id,contact_id,message_digest,kind,source,
            occurred_at,time_basis,returning_after_days)
        SELECT 9000,page_id,id,sha256('prior'),'outbound','messenger','2023-02-01','provider',30
        FROM horizontal_peer.contacts;
    `);
    await db.exec(sql('insights-coordinator'));
    const local = await one('SELECT id v FROM horizontal.contacts');
    const remote = await one('SELECT id v FROM horizontal_peer.contacts');
    const at = '2024-04-01T06:30:00Z';
    const inbound = { kind:'inbound',message_id:'initial',occurred_at:at,collector:'saved_history' };
    const echo = { kind:'outbound',message_id:'echo',occurred_at:'2024-04-01T07:00:00Z',collector:'saved_history' };
    assert.deepEqual(await collect(remote,[echo,inbound,{...inbound,occurred_at:'2021-01-01'},{}]),
        {accepted:2,invalid:1,historical_ignored:1,changed:2});
    assert.equal((await collect(remote,[echo,inbound])).changed,0);
    assert.equal((await collect(local,[inbound])).changed,0);
    assert.equal((await collect(local,[{...echo,message_id:'bulk-skip'}])).accepted,0);
    assert.equal((await collect(local,[{...inbound,message_id:'local'}])).changed,1);
    assert.equal((await collect(remote,[{...inbound,message_id:'later',occurred_at:'2024-06-01'}])).changed,1);
    assert.equal(await one('SELECT count(*)::int v FROM public.tokko_inquiry_episode_facts'),3);
    assert.equal(await one("SELECT count(*)::int v FROM public.tokko_inquiry_episode_facts WHERE kind='new_contact'"),2);
    assert.equal(await one('SELECT min(id)>9000 v FROM public.tokko_inquiry_events WHERE id<>9000'),true);
    assert.equal(await one('SELECT count(*)=count(DISTINCT id) v FROM public.tokko_inquiry_events'),true);
    const bulk = {...echo,message_id:'bulk-a',time_basis:'accepted_send'};
    assert.equal((await collect(remote,[bulk])).changed,1);
    assert.equal((await collect(remote,[{...bulk,time_basis:'provider',occurred_at:at}])).changed,1);
    assert.equal(await one(`SELECT count(*)::int v FROM public.tokko_inquiry_events WHERE source='campaign'
        AND actor_user_id=$1 AND occurred_at=$2 AND time_basis='provider'`,[actor,at]),1);
    await db.query(`INSERT INTO horizontal_peer.outbound_message_events(page_id,contact_id,message_id,source_type,actor_user_id)
        VALUES($1,$2,'echo','manual',$3)`,[page,remote,actor]);
    assert.equal((await collect(remote,[echo])).changed,1);
    assert.equal(await one(`SELECT count(*)::int v FROM public.tokko_inquiry_events WHERE source='manual'
        AND actor_user_id=$1 AND event_key(tokko_inquiry_events)='sha256:'||encode(sha256('echo'),'hex')`,[actor]),1);
    await assert.rejects(collect(remote,[inbound],actor),/outside Page/);
    await assert.rejects(collect(remote,Array(101).fill(inbound)),/Invalid event batch/);
    await assert.rejects(hour(remote,at,actor),/Invalid contact interaction/);
    await assert.rejects(hour(local,null),/Invalid contact interaction/);
    await db.exec('SET ROLE anon');
    await assert.rejects(hour(local,at),/permission denied/);
    await db.exec('RESET ROLE; SET ROLE service_role');
    await assert.rejects(db.query('SELECT * FROM horizontal_peer.write_insight'),/permission denied/);
    await hour(local,at);
    await hour(remote,at);
    await hour(remote,'2024-04-01T05:00:00Z');
    assert.equal(await one(`SELECT best_contact_hour=13 AND best_contact_confidence='medium' v
        FROM public.contacts WHERE id=$1`,[remote]),true);
    await db.query(`INSERT INTO public.contact_interactions(page_id,contact_id,hour_of_day,interaction_at,is_from_contact)
        VALUES ($1,$2,10,$3,false)`,[page,remote,at]);
    for (const hourAt of ['06:00','06:45','06:15']) await hour(remote,'2024-04-01T'+hourAt+':00Z');
    assert.equal(await one(`SELECT best_contact_hour=14 AND best_contact_confidence='high' v
        FROM public.contacts WHERE id=$1`,[remote]),true);
    assert.equal(await one('SELECT count(*)::int v FROM public.contact_interactions'),7);
    await db.exec('RESET ROLE');
    assert.equal(await one(`SELECT interaction_count=4 AND first_interaction_at='2024-04-01T06:00:00Z'
        AND last_interaction_at='2024-04-01T06:45:00Z' v FROM horizontal_peer.contact_interaction_hourly_stats
        WHERE hour_of_day=14`),true);
    await db.exec('UPDATE horizontal_peer.buckets SET epoch=2');
    await assert.rejects(hour(remote,at));
    await assert.rejects(collect(remote,[inbound]));
    console.log('PASS two-owner inquiry batches, attribution, episodes, hourly ranks, scopes and stale write rejection');
} catch (error) {
    console.error(error.message,error.where,error.stack?.split('\n').filter(line=>line.includes('test-insights')).join('\n'));
    process.exitCode=1;
} finally { await db.close(); }
