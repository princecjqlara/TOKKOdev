// Execute real PostgreSQL in a disposable local database; net.http_get is a stub.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { verifyResumableMessagingScan } from './verify-resumable-messaging-scan.mjs';
const require = createRequire(resolve(process.env.TOKKO_TEST_TOOLS || 'outputs/campaign-scale-tools/package.json'));
const { PGlite } = require('@electric-sql/pglite');
const db = await PGlite.create();
let checks = 0;
const eq = (actual, expected) => { assert.deepEqual(actual, expected); checks++; };
const scalar = async (sql, args = []) => (await db.query(sql, args)).rows[0].value;
const page = '10000000-0000-4000-8000-000000000001';
const other = '10000000-0000-4000-8000-000000000002';
const owner = '20000000-0000-4000-8000-000000000001';
const sql = name => fs.readFileSync(`database/${name}`, 'utf8');
try {
    await db.exec(`CREATE ROLE service_role;CREATE ROLE anon;CREATE ROLE authenticated;CREATE SCHEMA app_private;
    CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
    CREATE TABLE pages(id uuid PRIMARY KEY,fb_page_id text,name text,access_token text,last_synced_at timestamptz,
        updated_at timestamptz,messaging_auto_tag_enabled boolean DEFAULT true);
    CREATE TABLE contacts(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),page_id uuid REFERENCES pages,psid text,name text,
        first_interaction_at timestamptz,last_interaction_at timestamptz,last_inbound_at timestamptz,best_contact_hour integer,
        best_contact_confidence text,best_contact_hours jsonb,interaction_count integer,created_at timestamptz DEFAULT now(),
        updated_at timestamptz,UNIQUE(page_id,psid));
    CREATE TABLE page_sync_leases(page_id uuid PRIMARY KEY,owner text,expires_at timestamptz);
    CREATE FUNCTION acquire_page_sync_lease(p_page_id uuid,p_owner text,p_seconds integer) RETURNS boolean LANGUAGE plpgsql AS $$
     BEGIN INSERT INTO page_sync_leases VALUES(p_page_id,p_owner,now()+make_interval(secs=>p_seconds)) ON CONFLICT DO NOTHING;
     RETURN FOUND;END;$$;
    CREATE FUNCTION release_page_sync_lease(p_page_id uuid,p_owner text) RETURNS void LANGUAGE sql AS $$
     DELETE FROM page_sync_leases WHERE page_id=p_page_id AND owner=p_owner;$$;
    CREATE TABLE users(id uuid PRIMARY KEY,is_active boolean DEFAULT true,expires_at timestamptz,created_by uuid,account_kind text,facebook_id text);
    CREATE TABLE user_pages(user_id uuid,page_id uuid);
    CREATE TABLE tokko_auth_identities(user_id uuid,provider text,subject text);
    CREATE FUNCTION tokko_assert_manager(uuid,uuid[]) RETURNS void LANGUAGE sql AS 'SELECT';
    CREATE TABLE outbound_message_events(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),page_id uuid,contact_id uuid,
        message_id text UNIQUE,source_type text,actor_user_id uuid,sent_at timestamptz);
    CREATE INDEX idx_outbound_message_events_page_message ON outbound_message_events(page_id,message_id);
    CREATE INDEX idx_outbound_message_events_page_sent ON outbound_message_events(page_id,sent_at DESC);
    INSERT INTO pages(id,fb_page_id,name,access_token) VALUES('${page}','fb-page','Fixture','fixture'),('${other}','other','Other','fixture');`);
    await db.exec(sql('migration_durable_contact_import.sql'));
    await db.exec(sql('migration_inquiry_insights.sql'));
    await db.exec(`UPDATE app_private.tokko_insight_config SET started_at=now()-interval '1 year';
    UPDATE tokko_insight_settings SET started_at=now()-interval '1 year';
    CREATE TABLE writes(kind text PRIMARY KEY,total integer DEFAULT 0);
    INSERT INTO writes(kind) VALUES('contact'),('event'),('settings');
    CREATE FUNCTION count_write() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN
     UPDATE writes SET total=total+1 WHERE kind=TG_ARGV[0];RETURN NEW;END;$$;
    CREATE TRIGGER contact_write AFTER UPDATE ON contacts FOR EACH ROW EXECUTE FUNCTION count_write('contact');
    CREATE TRIGGER event_write AFTER UPDATE ON tokko_inquiry_events FOR EACH ROW EXECUTE FUNCTION count_write('event');
    CREATE TRIGGER settings_write AFTER UPDATE ON tokko_insight_settings FOR EACH ROW EXECUTE FUNCTION count_write('settings');`);
    const at = new Date(Date.now() - 3600_000).toISOString();
    const contacts = Array.from({ length: 100 }, (_, i) => ({ psid: `person-${i}`, name: `Customer ${i}`,
        last_interaction_at: at, last_inbound_at: at, best_contact_hour: 8 }));
    await db.query('SELECT request_contact_import($1,NULL,true)', [page]);
    const finish = async cursor => {
        await db.query('SELECT claim_contact_import($1,$2)', [owner, page]);
        return (await db.query('SELECT (finish_contact_import_slice($1,$2,$3::jsonb,$4,\'inbox\')).*',
            [page, owner, JSON.stringify(contacts), cursor])).rows[0];
    };
    await finish('first');
    const contact = await scalar('SELECT id value FROM contacts WHERE page_id=$1 AND psid=\'person-0\'', [page]);
    const event = JSON.stringify([{ message_id: 'observed', kind: 'inbound', source: 'messenger', occurred_at: at }]);
    const record = () => db.query('SELECT record_tokko_inquiry_events($1,$2,$3::jsonb,false)', [page, contact, event]);
    await record();
    await db.exec('UPDATE writes SET total=0');
    await finish('second');
    for (let i = 0; i < 100; i++) await record();
    const baseline = (await db.query('SELECT kind,total FROM writes ORDER BY kind')).rows;
    eq(baseline, [{ kind: 'contact', total: 100 }, { kind: 'event', total: 100 }, { kind: 'settings', total: 100 }]);
    await db.exec(sql('migration_efficient_ingestion.sql'));
    await db.exec(sql('migration_efficient_ingestion.sql'));
    await db.exec(sql('migration_outbound_insight_completion.sql'));
    const candidate = sql('migration_reduce_bulk_and_inquiry_reads.sql');
    const inquiryStart = candidate.indexOf('CREATE OR REPLACE FUNCTION public.record_tokko_inquiry_events(');
    assert.ok(inquiryStart >= 0);
    await db.exec(candidate.slice(inquiryStart, candidate.indexOf('$$;', inquiryStart) + 3));
    await db.exec('UPDATE writes SET total=0');
    eq((await finish('third')).processed_count, 300);
    for (let i = 0; i < 100; i++) await record();
    const optimized = (await db.query('SELECT kind,total FROM writes ORDER BY kind')).rows;
    eq(optimized, [{ kind: 'contact', total: 0 }, { kind: 'event', total: 0 }, { kind: 'settings', total: 0 }]);
    await db.exec(sql('migration_batch_saved_inquiries.sql'));
    const groups = [{ contact, events: JSON.parse(event) }, { contact: owner, events: JSON.parse(event) }];
    eq(await scalar('SELECT record_saved_inquiry_batch($1,$2) value', [page, JSON.stringify(groups)]), [true, false]);
    for (const role of ['anon', 'authenticated']) {
        eq(await scalar("SELECT has_function_privilege($1,'record_saved_inquiry_batch(uuid,jsonb)','EXECUTE') value", [role]), false);
    }
    eq(await scalar('SELECT count(*)::int value FROM contacts'), 100);
    eq(await scalar('SELECT count(*)::int value FROM tokko_inquiry_events'), 1);
    const savedContact = (await db.query('SELECT name,last_inbound_at::text,best_contact_hour FROM contacts WHERE id=$1', [contact])).rows[0];
    contacts[0].name = null;contacts[0].last_inbound_at = '2000-01-01';
    await finish('fourth');
    eq((await db.query('SELECT name,last_inbound_at::text,best_contact_hour FROM contacts WHERE id=$1', [contact])).rows[0], savedContact);
    eq(await scalar('SELECT processed_count value FROM page_contact_imports WHERE page_id=$1', [page]), 400);
    await assert.rejects(() => db.query('SELECT record_tokko_inquiry_events($1,$2,$3::jsonb,false)', [other, contact, event]));checks++;
    for (const role of ['anon', 'authenticated']) {
        eq(await scalar("SELECT has_function_privilege($1,'record_tokko_inquiry_events(uuid,uuid,jsonb,boolean)','EXECUTE') value", [role]), false);
        eq(await scalar("SELECT has_function_privilege($1,'finish_contact_import_slice(uuid,uuid,jsonb,text,text)','EXECUTE') value", [role]), false);
    }
    await db.query(`INSERT INTO outbound_message_events(page_id,message_id,source_type,sent_at)
        VALUES($1,'late-contact','manual',$2)`, [page, at]);
    eq(await scalar("SELECT count(*)::int value FROM tokko_inquiry_events WHERE message_id='late-contact'"), 0);
    await db.query(`INSERT INTO outbound_message_events(page_id,contact_id,message_id,source_type,sent_at)
        VALUES($1,$2,'late-contact','manual',$3) ON CONFLICT(message_id) DO UPDATE
        SET contact_id=EXCLUDED.contact_id,source_type=EXCLUDED.source_type`, [page, contact, at]);
    eq(await scalar("SELECT count(*)::int value FROM tokko_inquiry_events WHERE message_id='late-contact' AND contact_id=$1", [contact]), 1);

    // Replacing only the dispatch call retains the exact installed predicates.
    await db.exec(`CREATE SCHEMA cron;CREATE SCHEMA net;
    CREATE TABLE cron.job(jobid bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,jobname text,schedule text,command text,active boolean DEFAULT true);
    CREATE FUNCTION cron.alter_job(job_id bigint,command text) RETURNS void LANGUAGE sql AS $$UPDATE cron.job SET command=alter_job.command WHERE jobid=job_id;$$;
    CREATE TABLE net._http_response(id bigint PRIMARY KEY,status_code integer,timed_out boolean DEFAULT false,error_msg text,created timestamptz DEFAULT clock_timestamp());
    CREATE TABLE net.requests(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,url text);
    CREATE FUNCTION net.http_get(url text,timeout_milliseconds integer DEFAULT 30000) RETURNS bigint LANGUAGE sql AS $$
     INSERT INTO net.requests(url) VALUES(http_get.url) RETURNING id;$$;
    INSERT INTO cron.job(jobname,schedule,command,active) VALUES
     ('tokko-campaign-delivery','* * * * *',$cmd$SELECT net.http_get(url:='https://tokkosystem.vercel.app/api/cron/campaign-scheduled') WHERE FALSE$cmd$,false),
     ('tokko-messaging-auto-tag','* * * * *',$cmd$SELECT net.http_get(url:='https://tokkosystem.vercel.app/api/cron/messaging-auto-tag') FROM generate_series(1,3)$cmd$,true),
     ('tokko-saved-data-workers','* * * * *',$cmd$SELECT net.http_get(url:='https://tokkosystem.vercel.app/api/cron/sync') WHERE TRUE$cmd$,true);`);
    const before = (await db.query('SELECT * FROM cron.job ORDER BY jobid')).rows;
    await db.exec(sql('migration_worker_dispatch_backoff.sql'));
    await db.exec(sql('migration_worker_dispatch_backoff.sql'));
    const after = (await db.query('SELECT * FROM cron.job ORDER BY jobid')).rows;
    eq(after.map(j => ({ ...j, command: j.command.replaceAll('app_private.dispatch_tokko_worker', 'net.http_get') })), before);
    const url = 'https://tokkosystem.vercel.app/api/cron/messaging-auto-tag';
    const dispatch = async () => (await db.query('SELECT app_private.dispatch_tokko_worker($1) request_id FROM generate_series(1,3)', [url])).rows;
    eq((await dispatch()).length, 1);
    const respond = async (status, timedOut = false) => {
        await db.query(`INSERT INTO net._http_response(id,status_code,timed_out)
        SELECT last_request_id,$1,$2 FROM app_private.worker_dispatch_state WHERE url=$3`, [status, timedOut, url]);
        await db.query("UPDATE app_private.worker_dispatch_state SET last_batch_at=now()-interval '1 second' WHERE url=$1", [url]);
    };
    await respond(200);eq((await dispatch()).length, 3);
    await respond(402);eq((await dispatch()).length, 0);
    eq(await scalar('SELECT healthy value FROM app_private.worker_dispatch_state WHERE url=$1', [url]), false);
    const failures = await scalar('SELECT consecutive_failures value FROM app_private.worker_dispatch_state WHERE url=$1', [url]);
    for (let i = 0; i < 25; i++) eq((await dispatch()).length, 0);
    eq(await scalar('SELECT consecutive_failures value FROM app_private.worker_dispatch_state WHERE url=$1', [url]), failures);
    for (const status of [402, 403, 404, 410, 429, 500, 503]) {
        await db.query("UPDATE app_private.worker_dispatch_state SET next_attempt_at=now()-interval '1 second',last_batch_at=NULL WHERE url=$1", [url]);
        eq((await dispatch()).length, 1);
        await respond(status);eq((await dispatch()).length, 0);
        eq(await scalar("SELECT next_attempt_at<=clock_timestamp()+interval '15 minutes' value FROM app_private.worker_dispatch_state WHERE url=$1", [url]), true);
    }
    await db.query("UPDATE app_private.worker_dispatch_state SET next_attempt_at=now()-interval '1 second',last_batch_at=NULL WHERE url=$1", [url]);
    eq((await dispatch()).length, 1);
    await respond(200);eq((await dispatch()).length, 3);
    eq(await scalar('SELECT consecutive_failures value FROM app_private.worker_dispatch_state WHERE url=$1', [url]), 0);
    await db.query("UPDATE app_private.worker_dispatch_state SET last_batch_at=NULL WHERE url=$1", [url]);
    eq((await dispatch()).length, 0); // pending requests are not overlapped
    await db.query("UPDATE app_private.worker_dispatch_state SET last_requested_at=now()-interval '5 minutes',last_batch_at=NULL WHERE url=$1", [url]);
    eq((await dispatch()).length, 0); // missing responses enter a bounded cooldown
    await assert.rejects(() => db.query("SELECT app_private.dispatch_tokko_worker('https://other.example/api/cron/sync')"));checks++;
    for (const role of ['anon', 'authenticated', 'service_role']) {
        eq(await scalar("SELECT has_function_privilege($1,'app_private.dispatch_tokko_worker(text,integer)','EXECUTE') value", [role]), false);
    }

    await db.query(`INSERT INTO outbound_message_events(page_id,message_id,source_type,sent_at)
    SELECT $1,'synthetic-'||i,'campaign',now() FROM generate_series(1,10000) i`, [page]);
    const rowsBefore = await scalar('SELECT count(*)::int value FROM outbound_message_events');
    await db.exec(sql('migration_compact_outbound_indexes.sql'));
    await db.exec(sql('migration_compact_outbound_indexes.sql'));
    eq(await scalar("SELECT to_regclass('public.idx_outbound_message_events_page_message') IS NULL value"), true);
    eq(await scalar("SELECT to_regclass('public.idx_outbound_message_events_page_sent') IS NOT NULL value"), true);
    eq(await scalar('SELECT count(*)::int value FROM outbound_message_events'), rowsBefore);
    await assert.rejects(() => db.query("INSERT INTO outbound_message_events(message_id) VALUES('synthetic-1')"));checks++;
    await db.exec('SET enable_seqscan=off');
    const plan = await db.query('EXPLAIN (FORMAT JSON) SELECT source_type FROM outbound_message_events WHERE page_id=$1 AND message_id=$2', [page, 'synthetic-500']);
    eq(JSON.stringify(plan.rows).includes('outbound_message_events_message_id_key'), true);
    checks += await verifyResumableMessagingScan(db, page, owner, contact);
    console.log(JSON.stringify({ passed: true, checks, baseline_duplicate_writes: baseline, optimized_duplicate_writes: optimized,
        production_writes: 0, real_http_requests: 0, customer_messages_sent: 0 }));
} catch (error) {
    console.log(JSON.stringify({ passed: false, checks, error: { code: error.code, message: error.message } }));
    process.exitCode = 1;
} finally { await db.close(); }
