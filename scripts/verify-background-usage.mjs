// Exercise the exact new predicates on synthetic records without a scheduler.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';

const require = createRequire(resolve(process.env.TOKKO_TEST_TOOLS || 'outputs/campaign-scale-tools/package.json'));
const { PGlite } = require('@electric-sql/pglite');
const db = await PGlite.create();
const sql = file => readFileSync('database/migration_' + file + '.sql', 'utf8');
const [, history, , idle] = sql('reduce_background_usage').split('$gate$');
const storage = sql('reuse_delivery_failure_space');
const query = async text => (await db.query(text)).rows;
try {
    await db.exec(`CREATE SCHEMA app_private;
        CREATE TABLE app_private.schema_migrations(version text primary key,description text);
        INSERT INTO app_private.schema_migrations(version) VALUES ('20261215_001');
        CREATE TABLE app_private.worker_dispatch_state(url text, healthy boolean, last_requested_at timestamptz);
        CREATE TABLE contacts(page_id uuid,last_inbound_at timestamptz);
        CREATE TABLE campaign_delivery_failures(campaign_id uuid,contact_id uuid,failed_at timestamptz,
            diagnostic jsonb, PRIMARY KEY (campaign_id,contact_id));
        CREATE INDEX idx_campaign_delivery_failures_campaign_failed ON campaign_delivery_failures(campaign_id,failed_at DESC);
        INSERT INTO campaign_delivery_failures SELECT gen_random_uuid(),gen_random_uuid(),now(),jsonb_build_object('n',n)
            FROM generate_series(1,5000) n;`);
    const due = async (attempted = 'now()', count = 20, status = 'queued', error = 'null', retry = 'null') =>
        (await query(`SELECT true ${history} AS eligible FROM (SELECT ${attempted}::timestamptz attempted_at,
            ${count} processed_count, '${status}' status, ${error}::text last_error, ${retry}::timestamptz retry_after) j`))[0].eligible;
    assert.equal(await due(), true);
    await db.exec(`INSERT INTO app_private.worker_dispatch_state VALUES
        ('https://tokkomessenger.vercel.app/api/cron/sync',true,now()-interval '1 minute')`);
    assert.equal(await due(), false);
    assert.equal(await due('null'), true);
    assert.equal(await due('now()',0), true);
    assert.equal(await due('now()',10,'running'), true);
    assert.equal(await due('now()',10,'queued',"'error'"), true);
    assert.equal(await due('now()',10,'queued','null','now()'), true);
    await db.exec('UPDATE app_private.worker_dispatch_state SET healthy=false');
    assert.equal(await due(), true);
    await db.exec("UPDATE app_private.worker_dispatch_state SET healthy=true,last_requested_at=now()-interval '2 minutes'");
    assert.equal(await due(), true);
    const fallback = async minutes => (await query(`SELECT false ${idle} AS eligible FROM
        (SELECT '00000000-0000-4000-8000-000000000001'::uuid id,now()-interval '${minutes} minutes' messaging_auto_tag_checked_at) p`))[0].eligible;
    assert.equal(await fallback(40),false);
    assert.equal(await fallback(61),true);
    await db.exec(`INSERT INTO contacts VALUES ('00000000-0000-4000-8000-000000000001',now()-interval '2 hours')`);
    assert.equal(await fallback(40),true);
    assert.equal(await fallback(25),false);
    const inventory = () => query(`SELECT count(*)::int n, sum(hashtextextended(f::text,0)) checksum
        FROM campaign_delivery_failures f`);
    const records = await inventory();
    await db.exec(storage.replace(/COMMIT;\s*$/, 'ROLLBACK;'));
    assert.deepEqual(await inventory(),records);
    await db.exec(storage);
    assert.deepEqual(await inventory(),records);
    await assert.rejects(db.exec(storage), /Unexpected failure storage baseline/);
    await db.exec('ROLLBACK');
    console.log('Import and idle scan predicates passed. All 5,000 failure records survived rollback and rebuild. Replay rejected.');
} finally { await db.close(); }
