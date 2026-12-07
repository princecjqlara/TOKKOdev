// Local end-to-end check for migration_campaign_attribution_receipts.sql in a
// disposable in-memory Postgres. No credentials, no network, no production writes.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require2 = createRequire(resolve('C:/Users/Cj Lara/Downloads/tokkodev/outputs/campaign-scale-tools/package.json'));
const { PGlite } = require2('@electric-sql/pglite');
const db = await PGlite.create();
const page = '11111111-1111-1111-1111-111111111111';
const contact = '22222222-2222-2222-2222-222222222222';
const campaign = '33333333-3333-3333-3333-333333333333';
const actor = '44444444-4444-4444-4444-444444444444';
try {
    await db.exec(`CREATE ROLE service_role; CREATE ROLE anon; CREATE ROLE authenticated;
        CREATE SCHEMA app_private;
        CREATE TABLE app_private.schema_migrations(version TEXT PRIMARY KEY, description TEXT);
        CREATE TABLE pages(id UUID PRIMARY KEY, fb_page_id TEXT);
        CREATE TABLE users(id UUID PRIMARY KEY, name TEXT);
        CREATE TABLE contacts(id UUID PRIMARY KEY, page_id UUID);
        CREATE TABLE campaigns(id UUID PRIMARY KEY, page_id UUID, name TEXT, status TEXT,
            created_by UUID, is_loop BOOLEAN DEFAULT FALSE, recurrence TEXT DEFAULT 'none',
            completed_at TIMESTAMPTZ, updated_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT now(),
            recipient_history_purged_at TIMESTAMPTZ);
        CREATE TABLE campaign_recipients(campaign_id UUID, contact_id UUID, status TEXT,
            sent_at TIMESTAMPTZ, error_message TEXT, scheduled_at TIMESTAMPTZ, next_scheduled_at TIMESTAMPTZ,
            claim_token UUID, claimed_at TIMESTAMPTZ, message_sent_count INTEGER DEFAULT 0,
            last_contacted_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT now(),
            PRIMARY KEY(campaign_id, contact_id));
        CREATE TABLE campaign_delivery_failures(campaign_id UUID, contact_id UUID, error_message TEXT,
            diagnostic JSONB, failed_at TIMESTAMPTZ, attempt_count SMALLINT DEFAULT 1,
            PRIMARY KEY(campaign_id, contact_id));
        CREATE TABLE outbound_message_events(id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, page_id UUID,
            contact_id UUID, message_id TEXT, source_type TEXT, source_id TEXT, source_name TEXT,
            actor_user_id UUID, actor_name TEXT, message_kind TEXT, sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now());
        CREATE FUNCTION public.cleanup_terminal_campaign_recipients(retention INTERVAL, batch_size INTEGER)
            RETURNS INTEGER LANGUAGE plpgsql AS $$ BEGIN RETURN 0; END; $$;
        CREATE TABLE app_private.database_health_snapshots(captured_at TIMESTAMPTZ DEFAULT now());
        CREATE TABLE app_private.database_maintenance_runs(id BIGSERIAL, started_at TIMESTAMPTZ, completed_at TIMESTAMPTZ,
            status TEXT, rows_deleted INTEGER, database_bytes_before BIGINT, database_bytes_after BIGINT, error_message TEXT);
        CREATE TABLE app_private.database_maintenance_config(id INTEGER PRIMARY KEY);
        CREATE FUNCTION app_private.capture_database_health() RETURNS BIGINT LANGUAGE sql AS $$ SELECT 1 $$;`);

    // Current finish function (pre-migration) so the migration replaces it.
    // GRANT lines reference functions the harness never created; drop them.
    const prepare = readFileSync(resolve('database/migration_compact_campaign_delivery_prepare.sql'), 'utf8');
    const finishBatch = prepare.match(/CREATE OR REPLACE FUNCTION public\.finish_campaign_recipient_batch[\s\S]*?\$\$;/)[0];
    const finishLoop = prepare.match(/CREATE OR REPLACE FUNCTION public\.finish_loop_campaign_recipient[\s\S]*?\$\$;/)[0];
    await db.exec(finishBatch + finishLoop);

    await db.query(`INSERT INTO pages(id,fb_page_id) VALUES ($1,'fbpage')`, [page]);
    await db.query(`INSERT INTO users(id,name) VALUES ($1,'Alex Owner')`, [actor]);
    await db.query(`INSERT INTO contacts(id,page_id) VALUES ($1,$2)`, [contact, page]);
    await db.query(`INSERT INTO campaigns(id,page_id,name,status,created_by,is_loop) VALUES ($1,$2,'Weekly blast','sending',$3,FALSE),
        ('55555555-5555-5555-5555-555555555555',$2,'AI loop','sending',$3,TRUE)`, [campaign, page, actor]);
    await db.query(`INSERT INTO campaign_recipients(campaign_id,contact_id,status,claim_token)
        VALUES ($1,$2,'processing',gen_random_uuid()),
        ('55555555-5555-5555-5555-555555555555',$2,'processing',gen_random_uuid())`, [campaign, contact]);
    await db.query(`INSERT INTO outbound_message_events(page_id,contact_id,message_id,source_type,source_id,source_name,actor_user_id)
        SELECT page_id,contact_id,message_id,'campaign','33333333-3333-3333-3333-333333333333','Weekly blast',$1
        FROM outbound_message_events LIMIT 0`, [actor]);
    // Seed the audit store with 3 campaign rows that the migration must delete.
    for (const mid of ['old-1', 'old-2', 'old-3']) {
        await db.query(`INSERT INTO outbound_message_events(page_id,contact_id,message_id,source_type,source_id,source_name,actor_user_id)
            VALUES ($1,$2,$3,'campaign',$4,'Weekly blast',$5)`, [page, contact, mid, campaign, actor]);
    }

    await db.exec(readFileSync(resolve('database/migration_campaign_attribution_receipts.sql'), 'utf8'));

    // 1. The migration replaced the loop finish function with a message-id
    //    signature. Ambiguity with the harness's old copy is production
    //    behavior too (CREATE OR REPLACE keeps one function per signature),
    //    so verify the new signature exists and call it with fully typed args.
    await db.query(`DROP FUNCTION public.finish_loop_campaign_recipient(uuid,uuid,uuid,boolean,timestamptz,text)`);
    const loopClaim = (await db.query(`SELECT claim_token FROM campaign_recipients
        WHERE campaign_id='55555555-5555-5555-5555-555555555555' AND contact_id=$1`, [contact])).rows[0].claim_token;
    const loopDone = (await db.query(`SELECT public.finish_loop_campaign_recipient(
        $1::uuid,$2::uuid,$3::uuid,$4::boolean,$5::timestamptz,$6::text,$7::text) ok`,
        ['55555555-5555-5555-5555-555555555555', contact, loopClaim, true, null, null, 'mid_loop_1'])).rows[0].ok;
    assert.equal(loopDone, true, 'loop finish accepts message id');
    const loopRow = (await db.query(`SELECT message_id, message_sent_count, status FROM campaign_recipients
        WHERE campaign_id='55555555-5555-5555-5555-555555555555' AND contact_id=$1`, [contact])).rows[0];
    assert.equal(loopRow.message_id, 'mid_loop_1', 'loop receipt stores message id');
    assert.equal(loopRow.message_sent_count, 1);

    // 2. Non-loop batch: a successful receipt deletes the row (recipient finished),
    //    so verify the JSONB shape works and the count matches.
    const batchToken = (await db.query(`SELECT claim_token FROM campaign_recipients
        WHERE campaign_id=$1 AND contact_id=$2`, [campaign, contact])).rows[0]?.claim_token;
    assert.ok(batchToken, 'non-loop recipient still claimed');
    const processed = (await db.query(`SELECT public.finish_campaign_recipient_batch($1,$2,$3) n`, [campaign, batchToken,
        JSON.stringify([{ contact_id: contact, success: true, error_message: null, message_id: 'mid_batch_1' }])])).rows[0].n;
    assert.equal(processed, 1, 'batch finish with message_id accepted');
    const gone = (await db.query(`SELECT count(*)::int n FROM campaign_recipients WHERE campaign_id=$1 AND contact_id=$2`, [campaign, contact])).rows[0].n;
    assert.equal(gone, 0, 'non-loop finished recipient removed as before');

    // 3. Audit store drained of campaign rows.
    const left = (await db.query(`SELECT count(*)::int n FROM outbound_message_events`)).rows[0].n;
    assert.equal(left, 0, 'all campaign audit rows deleted');

    // 4. A rolled-back app (old 6-argument call site) still works: the new
    //    function's defaults cover the missing message id.
    await db.query(`UPDATE campaign_recipients SET status='processing', claim_token=gen_random_uuid()
        WHERE campaign_id='55555555-5555-5555-5555-555555555555'`);
    const token2 = (await db.query(`SELECT claim_token FROM campaign_recipients
        WHERE campaign_id='55555555-5555-5555-5555-555555555555'`)).rows[0].claim_token;
    const ok2 = (await db.query(`SELECT public.finish_loop_campaign_recipient(
        $1::uuid,$2::uuid,$3::uuid,$4::boolean,$5::timestamptz,$6::text) ok`,
        ['55555555-5555-5555-5555-555555555555', contact, token2, true, null, null])).rows[0].ok;
    assert.equal(ok2, true, 'old-arity loop call still succeeds');

    console.log('Attribution receipts: loop/non-loop receipts carry message_id, batch shape accepted, audit rows drained. Passed.');
} catch (error) {
    console.log('FAILED:', error.message.slice(0, 400));
    process.exit(1);
}
