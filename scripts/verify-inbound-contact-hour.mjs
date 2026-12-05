import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(resolve('outputs/campaign-scale-tools/package.json'));
const { PGlite } = require('@electric-sql/pglite');
const db = await PGlite.create();
const page = '10000000-0000-4000-8000-000000000001';
const contact = '20000000-0000-4000-8000-000000000001';
try {
    await db.exec(`CREATE ROLE service_role; CREATE ROLE anon; CREATE ROLE authenticated;
        CREATE SCHEMA app_private; CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
        CREATE TABLE pages(id uuid PRIMARY KEY);
        CREATE TABLE contacts(id uuid PRIMARY KEY,page_id uuid,best_contact_hour integer,best_contact_confidence text);
        CREATE TABLE contact_interactions(contact_id uuid,page_id uuid,hour_of_day integer,is_from_contact boolean,interaction_at timestamptz);
        INSERT INTO pages VALUES ('${page}'); INSERT INTO contacts(id,page_id) VALUES ('${contact}','${page}');`);
    for (const file of ['migration_compact_contact_interactions.sql', 'migration_record_inbound_contact_hour.sql']) {
        await db.exec(readFileSync(resolve('database', file), 'utf8'));
    }
    for (const [utcHour, hour, confidence] of [[2,10,'inferred'],[1,9,'medium'],[2,10,'medium'],[1,9,'medium'],[2,10,'high']]) {
        await db.query('SELECT public.record_inbound_contact_hour($1,$2,$3)', [page,contact,`2026-12-05T0${utcHour}:00:00Z`]);
        const { rows } = await db.query('SELECT best_contact_hour,best_contact_confidence FROM contacts');
        assert.deepEqual(rows, [{ best_contact_hour: hour, best_contact_confidence: confidence }]);
    }
    await assert.rejects(db.query('SELECT public.record_inbound_contact_hour($1,$2,now())',[contact,contact]), { code: '22023' });
    assert.equal((await db.query('SELECT sum(interaction_count)::int AS count FROM app_private.contact_interaction_hourly_stats')).rows[0].count,5);
    const { rows } = await db.query(`SELECT has_function_privilege('authenticated','public.record_inbound_contact_hour(uuid,uuid,timestamptz)','EXECUTE') AS client,
        has_function_privilege('service_role','public.record_inbound_contact_hour(uuid,uuid,timestamptz)','EXECUTE') AS worker`);
    assert.deepEqual(rows, [{ client:false, worker:true }]);
    console.log('Inbound hour count, timezone, confidence, ties, Page ownership and privileges passed.');
} finally {
    await db.close();
}
