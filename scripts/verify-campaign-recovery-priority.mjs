import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
const require = createRequire(resolve(process.env.TOKKO_TEST_TOOLS || 'outputs/campaign-scale-tools/package.json'));
const { PGlite } = require('@electric-sql/pglite');
const db = await PGlite.create();
const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12,'0');
const query = async (sql, args=[]) => (await db.query(sql, args)).rows[0].value;
const read = name => readFileSync('database/migration_' + name + '.sql','utf8').replaceAll('\r','');
const sql = read('campaign_recovery_priority');
const claim = n => query('SELECT tokko_claim_recovery_slice($1,$2) value',[id(1),n]);
try {
    await db.exec(`CREATE SCHEMA app_private;
        CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
        CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
        INSERT INTO app_private.schema_migrations(version) VALUES('20261216_002');
        CREATE TABLE campaigns(id uuid PRIMARY KEY,page_id uuid,status text,scheduled_at timestamptz,
            use_best_time boolean DEFAULT false,is_loop boolean DEFAULT false,background_delivery_enabled boolean DEFAULT true);
        CREATE TABLE contacts(id uuid PRIMARY KEY,page_id uuid,psid text,name text,best_contact_hour integer,
            last_interaction_at timestamptz,last_inbound_at timestamptz);
        CREATE TABLE campaign_recipients(campaign_id uuid,contact_id uuid,status text,claimed_at timestamptz,
            claim_token uuid,scheduled_at timestamptz,next_scheduled_at timestamptz,created_at timestamptz,
            PRIMARY KEY(campaign_id,contact_id));
        CREATE TABLE campaign_delivery_failures(campaign_id uuid,contact_id uuid,failed_at timestamptz,diagnostic jsonb);
        GRANT SELECT, UPDATE ON campaigns,campaign_recipients TO service_role;
        GRANT SELECT ON contacts,campaign_delivery_failures TO service_role;
        INSERT INTO campaigns(id,page_id,status) VALUES ('${id(1)}','${id(10)}','draft'),
            ('${id(2)}','${id(10)}','completed'),('${id(3)}','${id(11)}','completed');
        INSERT INTO contacts(id,page_id,psid)
            SELECT ('00000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'${id(10)}',n::text FROM generate_series(1,12)n;
        INSERT INTO campaign_recipients SELECT '${id(1)}',id,'pending' FROM contacts;
        UPDATE campaign_recipients SET status='processing',claimed_at=now()-interval '11 minutes' WHERE contact_id='${id(9)}';
        UPDATE campaign_recipients SET status='processing',claimed_at=now() WHERE contact_id='${id(10)}';
        UPDATE campaign_recipients SET status='sent' WHERE contact_id='${id(11)}';
        UPDATE contacts SET last_inbound_at=now() WHERE psid='3';
        UPDATE contacts SET last_inbound_at=now()-interval '2 days' WHERE psid='9';
        UPDATE contacts SET last_interaction_at=now() WHERE psid='4';
        INSERT INTO campaign_delivery_failures SELECT
            CASE WHEN psid='5' THEN '${id(3)}' ELSE '${id(2)}' END::uuid,id,
            now()-CASE WHEN psid='6' THEN interval '25 hours' ELSE interval '1 hour' END,
            jsonb_build_object('kind',CASE WHEN psid='7' THEN 'rate_limited' ELSE 'recipient_unavailable' END)
            FROM contacts WHERE psid NOT IN ('8','9');
    `);
    await db.exec(read('campaign_delivery_timeout_fix').match(/CREATE OR REPLACE FUNCTION public\.claim_campaign_recipients\([\s\S]+?\$\$;/)[0]);
    await db.exec(read('campaign_gateway_checks').match(/CREATE FUNCTION public\.tokko_claim_campaign_slice\([\s\S]+?\$body\$;/)[0]);
    await db.exec(sql.replace(/COMMIT;\s*$/, 'ROLLBACK;'));
    assert.equal(await query("SELECT to_regprocedure('tokko_claim_recovery_slice(uuid,integer)') IS NULL value"),true);
    await db.exec(sql);
    await assert.rejects(db.exec(sql), /Unexpected recovery queue baseline/);
    await db.exec('ROLLBACK');
    for (const role of ['anon','authenticated','service_role']) {
        assert.equal(await query(`SELECT has_function_privilege('${role}','tokko_claim_recovery_slice(uuid,integer)','execute') value`),
            role==='service_role');
    }
    await db.exec('SET ROLE service_role');
    assert.deepEqual(await claim(10),{status:'draft',batch:[]});
    await db.exec("UPDATE campaigns SET status='sending',scheduled_at=now() WHERE status='draft'");
    await assert.rejects(claim(5), /immediate background/);
    await db.exec('UPDATE campaigns SET scheduled_at=NULL');
    await assert.rejects(claim(21), /1 to 20/);
    const first = (await claim(8)).batch;
    assert.deepEqual(first.map(r=>r.contact_id),[3,9,4,5,6,7,8,1].map(id));
    assert.equal(new Set(first.map(r=>r.claim_token)).size,1);
    const second = (await claim(20)).batch;
    assert.deepEqual(second.map(r=>r.contact_id),[2,12].map(id));
    assert.notEqual(first[0].claim_token,second[0].claim_token);
    assert.deepEqual((await claim(20)).batch,[]);
    assert.equal(await query('SELECT count(*)::integer value FROM campaign_recipients'),12);
    await db.exec(`RESET ROLE;
        INSERT INTO contacts(id,page_id,psid,last_inbound_at)
            SELECT ('00000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'${id(10)}',n::text,
                now()-(2000-n)*interval '1 minute' FROM generate_series(1000,1255)n;
        INSERT INTO campaign_recipients SELECT '${id(1)}',id,'pending' FROM contacts WHERE psid::int>=1000;
        SET ROLE service_role`);
    const window = (await claim(20)).batch;
    assert.deepEqual(window.map(r=>r.contact_id),[...Array.from({ length: 19 },(_,i)=>id(1127-i)),id(1000)]);
    const ids = new Set(window.map(r=>r.contact_id));
    for (let i=0;i<12;i++) {
        for (const row of (await claim(20)).batch) {
            assert.ok(!ids.has(row.contact_id));
            ids.add(row.contact_id);
        }
    }
    assert.equal(ids.size,256);
    assert.deepEqual((await claim(20)).batch,[]);
    console.log('Recovery order, live and expired leases, Stop, permissions, rollback and replay passed.');
} finally { await db.close(); }
