import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(resolve(process.env.TOKKO_TEST_TOOLS || 'outputs/campaign-scale-tools/package.json'));
const { PGlite } = require('@electric-sql/pglite');
const db = await PGlite.create();
const sql = name => readFileSync(new URL('../../database/' + name + '.sql', import.meta.url), 'utf8');
const one = async (query, args = []) => (await db.query(query, args)).rows[0].v;
const page = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const user = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const draft = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const dynamic = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const include = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
const exclude = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
const create = (search = null) => one(
    "SELECT to_jsonb(a) v FROM public.create_filtered_tracked_bulk_campaign($1,$2,'Audience','Hello',p_search=>$3) a",
    [page, user, search]);
const review = confirm => one(`SELECT public.tokko_review_bulk_campaign($1,$2,'Review','Hello',
    NULL,NULL,NULL,'{}','{}','{}',NULL,NULL,'include',0,NULL,$3) v`, [page, user, confirm]);
const enqueue = rows => one('SELECT public.tokko_horizontal_enqueue_recipients($1,$2) v', [draft, JSON.stringify(rows)]);
const materialize = () => one('SELECT to_jsonb(a) v FROM public.materialize_dynamic_campaign_audience($1) a', [dynamic]);
const count = id => one('SELECT count(*)::int v FROM public.campaign_recipients WHERE campaign_id=$1', [id]);
try {
    await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE SCHEMA app_private;');
    for (const schema of ['horizontal', 'horizontal_peer']) {
        for (const file of ['bootstrap', 'relations', 'store', 'visible', 'recipient-owner']) {
            await db.exec(sql('horizontal/' + file).replace(/\bhorizontal\b/g, schema));
        }
    }
    await db.exec(`
        CREATE TABLE public.campaigns(id uuid PRIMARY KEY, page_id uuid, name text, message_text text, status text,
            total_recipients integer, sent_count integer, failed_count integer, created_by uuid, audience_mode text,
            audience_materialized_at timestamptz, use_best_time boolean, is_loop boolean, loop_status text,
            use_ai_message boolean, template_name text, template_language text, recurrence text,
            created_at timestamptz, updated_at timestamptz, audience_start_date date,
            audience_include_tag_ids jsonb, audience_exclude_tag_ids jsonb);
        INSERT INTO public.campaigns(id,page_id,status,total_recipients,audience_mode)
            VALUES('${draft}','${page}','scheduled',3,'specific'),('${dynamic}','${page}','sending',0,'dynamic');
    `);
    for (const file of ['coordinator', 'compat', 'recipient-coordinator']) await db.exec(sql('horizontal/' + file));
    const rules = sql('migration_review_bulk_and_import');
    await db.exec(rules.slice(rules.indexOf('CREATE FUNCTION app_private.tokko_bulk_contacts('),
        rules.indexOf('CREATE FUNCTION public.tokko_review_bulk_campaign(')));
    await db.exec(sql('horizontal/audience'));
    await db.exec(`
        INSERT INTO horizontal.owners(bucket,node,epoch,state)
            SELECT b,CASE WHEN b%2=0 THEN 'primary' ELSE 'db2' END,1,'ready' FROM generate_series(0,4095)b;
        CREATE TEMP TABLE fixture AS
            SELECT md5(n::text)::uuid id, n, CASE WHEN n=0 THEN '${user}' ELSE '${page}' END::uuid page_id
            FROM generate_series(0,1001)n;
    `);
    for (const [schema, node] of [['horizontal', 'primary'], ['horizontal_peer', 'db2']]) {
        await db.exec(`
            INSERT INTO ${schema}.buckets SELECT bucket,epoch,true FROM horizontal.owners WHERE node='${node}';
            INSERT INTO ${schema}.contacts(id,page_id,psid,name,last_interaction_at,first_interaction_at,bucket)
                SELECT f.id,f.page_id,f.n::text,'Contact '||f.n,'2025-01-01'::date+f.n,
                    CASE WHEN f.n=1 THEN '2022-01-01' ELSE '2025-01-02' END::date,b.bucket
                FROM fixture f JOIN ${schema}.buckets b ON b.bucket=horizontal.bucket_for(f.page_id,f.n::text);
            INSERT INTO ${schema}.contact_tags(contact_id,tag_id)
                SELECT id,'${include}' FROM ${schema}.contacts WHERE psid::integer<=800;
            INSERT INTO ${schema}.contact_tags(contact_id,tag_id)
                SELECT id,'${exclude}' FROM ${schema}.contacts WHERE psid='800';
            INSERT INTO ${schema}.campaign_delivery_failures(campaign_id,contact_id,error_message,diagnostic)
                SELECT '${draft}',id,'unavailable','{"kind":"recipient_unavailable"}'::jsonb FROM ${schema}.contacts WHERE psid='1';
            INSERT INTO ${schema}.campaign_recipients(campaign_id,contact_id)
                SELECT '${dynamic}',id FROM ${schema}.contacts WHERE psid='2';
        `);
    }
    const ids = (await db.query('SELECT id FROM fixture ORDER BY n LIMIT 5')).rows.map(row => row.id);
    const row = { contact_id: ids[1], scheduled_at: '2028-03-01T00:00:00Z' };
    await db.exec('SET ROLE anon');
    await assert.rejects(enqueue([row]), /permission denied/);
    await assert.rejects(create(), /permission denied/);
    await assert.rejects(materialize(), /permission denied/);
    await assert.rejects(review(null), /permission denied/);
    await db.exec('RESET ROLE; SET ROLE service_role');
    await assert.rejects(enqueue([{ contact_id: ids[0] }]), /Invalid audience/);
    await assert.rejects(enqueue([row, row]), /Invalid campaign recipient batch/);
    await assert.rejects(enqueue([{ ...row, status: 'sent' }]), /Invalid campaign recipient batch/);
    assert.equal(await enqueue([row]), 1);
    assert.equal(await enqueue([row, { contact_id: ids[2] }]), 2);
    await assert.rejects(enqueue([{ contact_id: ids[1] }, { contact_id: ids[3] }]), /Conflicting recipient replay/);
    assert.equal(await count(draft), 2);
    await db.exec(`RESET ROLE; UPDATE public.campaigns SET status='cancelled' WHERE id='${draft}'; SET ROLE service_role`);
    await assert.rejects(enqueue([row]), /no longer accepts/);

    // The full selection crosses the 500-row boundary twice.
    const all = await create();
    assert.equal(all.recipient_count, 1001);
    assert.equal(await count(all.campaign_id), 1001);
    await assert.rejects(create('not present'), /No sendable contacts/);
    const slice = await one(`SELECT to_jsonb(a) v FROM public.create_filtered_tracked_bulk_campaign(
        $1,$2,'Sliced','Hello',p_search=>'contact',p_include_tag_ids=>ARRAY[$3::uuid],p_exclude_tag_ids=>ARRAY[$4::uuid],
        p_excluded_contact_ids=>ARRAY[$5::uuid],p_date_from=>'2025-01-01',p_slice_offset=>1,p_slice_limit=>2) a`,
        [page, user, include, exclude, ids[3]]);
    assert.equal(slice.total_matched, 797);
    assert.equal(slice.recipient_count, 2);
    assert.deepEqual(await one(`SELECT jsonb_agg(c.psid ORDER BY c.psid) v FROM public.contacts c
        JOIN public.campaign_recipients r ON r.contact_id=c.id WHERE r.campaign_id=$1`, [slice.campaign_id]), ['797', '798']);
    assert.deepEqual(await review(null), { unavailable_count: 1 });
    const confirmed = await review(1);
    assert.equal(confirmed.skipped, 1);
    assert.equal(await count(confirmed.campaign_id), 1000);
    assert.equal(await one(`SELECT count(*)::int v FROM public.campaign_recipients
        WHERE campaign_id=$1 AND contact_id=$2`, [confirmed.campaign_id, ids[1]]), 0);

    await db.exec(`RESET ROLE; UPDATE public.campaigns SET audience_start_date='2025-01-01',
        audience_include_tag_ids='["${include}"]',audience_exclude_tag_ids='["${exclude}"]' WHERE id='${dynamic}';
        UPDATE horizontal.owners SET epoch=2 WHERE node='db2'; SET ROLE service_role`);
    await assert.rejects(materialize(), /changed placement/);
    assert.equal(await count(dynamic), 1);
    await db.exec("RESET ROLE; UPDATE horizontal.owners SET epoch=1 WHERE node='db2'; SET ROLE service_role");
    const prepared = await materialize();
    assert.equal(prepared.recipient_count, 798);
    assert.deepEqual(await materialize(), prepared);
    assert.equal(await count(dynamic), 798);
    console.log('PASS two-owner draft and scheduled retries, filtered ranges, reviewed exclusions and dynamic audiences');
} catch (error) {
    console.error(error.message, error.where, error.stack?.split('\n').filter(line => line.includes('test-audience')).join('\n'));
    process.exitCode = 1;
} finally {
    await db.close();
}
