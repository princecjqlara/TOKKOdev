import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { horizontalBucket } from '../../src/lib/shards/horizontal.mjs';

const require = createRequire(resolve(process.env.TOKKO_TEST_TOOLS || 'outputs/campaign-scale-tools/package.json'));
const { PGlite } = require('@electric-sql/pglite');
const db = await PGlite.create();
const sql = name => readFileSync(new URL('../../database/' + name + '.sql', import.meta.url), 'utf8');
const one = async (query, args = []) => (await db.query(query, args)).rows[0].v;
const page = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const owner = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const slot = horizontalBucket(page, 'remote');
const finish = (contacts, cursor, folder, lease = owner) => one(
    'SELECT to_jsonb(j) v FROM public.finish_contact_import_slice($1,$2,$3,$4,$5) j',
    [page, lease, JSON.stringify(contacts), cursor, folder]);
const scan = (action, payload = {}, lease = owner) => one(
    'SELECT public.messaging_scan_checkpoint($1,$2,$3,$4) v', [page, lease, action, JSON.stringify(payload)]);
const claim = () => db.exec(`UPDATE public.page_contact_imports SET status='running',
    lease_owner='${owner}',lease_until=now()+interval '5 minutes'`);
try {
    // Both owner schemas are local to PGlite. Only the Page lease release and inquiry
    // collector are simulated, so we can count their calls without scheduling work.
    await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE SCHEMA app_private;');
    for (const schema of ['horizontal', 'horizontal_peer']) {
        for (const file of ['bootstrap', 'relations', 'store', 'visible', 'write-owner']) {
            await db.exec(sql('horizontal/' + file).replace(/\bhorizontal\b/g, schema));
        }
    }
    for (const file of ['coordinator', 'compat', 'write-coordinator']) await db.exec(sql('horizontal/' + file));
    await db.exec(`
        INSERT INTO horizontal.owners(bucket,node,epoch,state)
            SELECT b,CASE WHEN b=${slot} THEN 'db2' ELSE 'primary' END,1,'ready' FROM generate_series(0,4095)b;
        INSERT INTO horizontal.buckets SELECT bucket,epoch,true FROM horizontal.owners WHERE node='primary';
        INSERT INTO horizontal_peer.buckets VALUES(${slot},1,true);
        CREATE TABLE public.pages(id uuid PRIMARY KEY, last_synced_at timestamptz, updated_at timestamptz,
            messaging_auto_tag_owner uuid, messaging_auto_tag_lease_until timestamptz,
            messaging_auto_tag_enabled boolean, messaging_auto_tag_cursor text,
            messaging_auto_tag_scan_started_at timestamptz, messaging_auto_tag_checked_at timestamptz,
            messaging_auto_tag_last_error text, messaging_auto_tag_attempted_at timestamptz);
        INSERT INTO public.pages(id,messaging_auto_tag_owner,messaging_auto_tag_lease_until,
            messaging_auto_tag_enabled,messaging_auto_tag_scan_started_at)
            VALUES('${page}','${owner}',now()+interval '5 minutes',true,now());
        CREATE TABLE public.tags(id uuid DEFAULT gen_random_uuid(), owner_type text, owner_id uuid,
            page_id uuid, is_default boolean, name text);
        INSERT INTO public.tags(owner_type,owner_id,is_default,name) VALUES
            ('page','${page}',true,'Converted'),('page','${page}',true,'Qualified'),
            ('page','${owner}',true,'Converted'),('user','${page}',true,'Converted'),
            ('page','${page}',false,'Converted');
        CREATE TABLE public.tokko_insight_settings(page_id uuid, started_at timestamptz);
        CREATE TABLE app_private.releases(page_id uuid, owner_id text);
        CREATE FUNCTION public.release_page_sync_lease(uuid,text) RETURNS void LANGUAGE sql AS
            'INSERT INTO app_private.releases VALUES($1,$2)';
        CREATE TABLE app_private.captured(page_id uuid, contact_id uuid, events jsonb);
        CREATE FUNCTION public.record_tokko_inquiry_events(uuid,uuid,jsonb,boolean) RETURNS void LANGUAGE sql AS
            'INSERT INTO app_private.captured VALUES($1,$2,$3)';
        CREATE FUNCTION app_private.campaign_message(uuid,text,uuid) RETURNS SETOF uuid LANGUAGE sql AS
            'SELECT NULL::uuid WHERE false';
    `);
    // Reuse the actual checkpoint tables and cascading receipt constraints.
    for (const migration of ['migration_durable_contact_import', 'migration_resumable_messaging_scan']) {
        await db.exec(sql(migration).split(/CREATE (?:OR REPLACE )?FUNCTION /)[0] + 'COMMIT;');
    }
    await db.exec(sql('horizontal/import'));
    await db.exec(`INSERT INTO public.page_contact_imports(page_id) VALUES('${page}'); SET ROLE anon;`);
    await assert.rejects(finish([], null, 'other'), /permission denied/);
    await assert.rejects(scan('load'), /permission denied/);
    await db.exec('RESET ROLE');
    await claim();
    const inbound = new Date(Date.now() - 60000).toISOString();
    const contacts = [
        { psid: 'local', name: 'Local', last_interaction_at: inbound, page_id: owner },
        { psid: 'remote', name: 'Remote', last_inbound_at: inbound, best_contact_hour: 14 }
    ];
    await assert.rejects(finish(contacts, 'next', 'inbox', page), /lease expired/);
    await assert.rejects(finish(contacts, null, 'spam'), /folders must be completed in order/);
    await db.exec('UPDATE horizontal_peer.buckets SET active=false');
    await assert.rejects(finish(contacts, 'next', 'inbox'), /Stale placement/);
    assert.equal(await one('SELECT processed_count=0 AND cursor IS NULL AND lease_owner=$1 v FROM public.page_contact_imports', [owner]), true);
    assert.equal(await one('SELECT count(*)::int v FROM app_private.releases'), 0);
    await db.exec('UPDATE horizontal_peer.buckets SET active=true; SET ROLE service_role');
    const saved = await finish(contacts, 'next', 'inbox');
    assert.equal(saved.processed_count, 2);
    assert.equal(saved.lease_owner, null);
    assert.equal(saved.cursor, 'next');
    await assert.rejects(finish(contacts, null, 'other'), /lease expired/);
    await db.exec('RESET ROLE');
    assert.equal(await one('SELECT page_id=$1 AND best_contact_confidence=\'none\' v FROM horizontal.contacts', [page]), true);
    assert.deepEqual(await one('SELECT best_contact_hours v FROM horizontal_peer.contacts'), [{ hour: 14, count: 1 }]);
    await claim();
    await assert.rejects(finish(contacts, 'next', 'inbox'), /repeated contact continuation/);
    const retry = await finish([{ psid: 'remote', name: null, last_inbound_at: '2000-01-01T00:00:00Z' }], null, 'other');
    assert.equal(retry.processed_count, 3);
    assert.equal(await one("SELECT name='Remote' AND last_inbound_at=$1 AND interaction_count=1 v FROM horizontal_peer.contacts", [inbound]), true);
    for (const folder of ['page_done', 'spam', null]) {
        await claim();
        assert.equal((await finish([], null, folder)).status, folder ? 'queued' : 'completed');
    }
    assert.equal(await one('SELECT count(*)::int v FROM app_private.releases WHERE page_id=$1 AND owner_id=$2', [page, owner]), 5);
    assert.equal(await one('SELECT p.last_synced_at=i.started_at v FROM pages p JOIN page_contact_imports i ON i.page_id=p.id'), true);

    await assert.rejects(scan('load', {}, page), /Stale messaging scan lease/);
    await db.exec('SET ROLE service_role');
    const batch = await scan('start', { since: inbound, conversations: [
        { id: 'a', psid: 'local' }, { id: 'b', psid: 'remote' }
    ] });
    assert.deepEqual(batch.conversations.map(c => c.done), [true, false]);
    await assert.rejects(scan('finish'), /Incomplete scan batch/);
    const events = ['converted', 'order_created', 'qualified'].map(stage => ({ kind: 'stage', stage }));
    const payload = { conversation_id: 'b', revision: 0, events, continuation: 'next' };
    await db.exec('RESET ROLE; UPDATE horizontal.owners SET epoch=2 WHERE node=\'db2\'');
    await assert.rejects(scan('history', payload), /Missing child identity/);
    assert.equal(await one('SELECT count(*)::int v FROM app_private.messaging_scan_receipts'), 0);
    assert.equal((await scan('load')).conversations[1].revision, 0);
    await db.exec("UPDATE horizontal.owners SET epoch=1 WHERE node='db2'; SET ROLE service_role");
    assert.equal((await scan('history', payload)).tagged, 2);
    await assert.rejects(scan('history', payload), /Stale conversation checkpoint/);
    assert.equal((await scan('history', { ...payload, revision: 1, done: true })).tagged, 0);
    assert.deepEqual(await scan('finish'), { more: false });
    await assert.rejects(scan('load'), /Stale messaging scan lease/);
    await db.exec('RESET ROLE');
    assert.equal(await one('SELECT count(*)::int v FROM horizontal_peer.contact_tags'), 2);
    assert.equal(await one('SELECT count(*)::int v FROM horizontal.contact_tags'), 0);
    assert.equal(await one('SELECT count(*)::int v FROM app_private.captured'), 1);
    assert.equal(await one('SELECT count(*)::int v FROM app_private.messaging_scan_receipts'), 0);
    console.log('PASS two-owner contact import, lease fencing, scan checkpoints, receipt replay and tag counts');
} catch (error) {
    console.error(error.message, error.where, error.stack?.split('\n').filter(line => line.includes('test-import')).join('\n'));
    process.exitCode = 1;
} finally {
    await db.close();
}
