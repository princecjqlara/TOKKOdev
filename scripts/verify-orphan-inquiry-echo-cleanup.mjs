import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(resolve('outputs/campaign-scale-tools/package.json'));
const { PGlite } = require('@electric-sql/pglite');
const db = await PGlite.create();
const scalar = async sql => Object.values((await db.query(sql)).rows[0])[0];
try {
    await db.exec(`CREATE SCHEMA cron; CREATE SCHEMA app_private;
        CREATE ROLE service_role; CREATE ROLE anon; CREATE ROLE authenticated;
        CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
        CREATE TABLE pages(id serial PRIMARY KEY,name text);
        CREATE TABLE contacts(id serial PRIMARY KEY,page_id integer REFERENCES pages(id),psid text,created_at timestamptz DEFAULT now());
        CREATE TABLE public.tokko_inquiry_events(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            page_id integer REFERENCES pages(id), contact_id integer REFERENCES contacts(id),
            event_key text NOT NULL, message_id text NOT NULL, kind text NOT NULL, source text NOT NULL,
            stage text, occurred_at timestamptz NOT NULL, recorded_at timestamptz DEFAULT now(),
            time_basis text DEFAULT 'provider', actor_user_id integer, new_contact boolean DEFAULT false,
            returning_after_days integer DEFAULT 30, UNIQUE(page_id,event_key));
        CREATE TABLE app_private.database_health_snapshots(captured_at timestamptz);
        CREATE TABLE app_private.database_maintenance_runs(started_at timestamptz,status text,rows_deleted int,database_bytes_before bigint,database_bytes_after bigint,error_message text);
        CREATE TABLE cron.job_run_details(runid bigint,end_time timestamptz);
        CREATE FUNCTION app_private.capture_database_health() RETURNS bigint LANGUAGE sql AS 'SELECT 1::bigint';
        CREATE FUNCTION public.cleanup_terminal_campaign_recipients(interval,int) RETURNS int LANGUAGE plpgsql AS 'BEGIN RETURN 0; END';
        CREATE FUNCTION public.cleanup_outbound_message_events(interval,int) RETURNS int LANGUAGE plpgsql AS 'BEGIN RETURN 0; END';
        CREATE FUNCTION public.cleanup_tokko_inquiry_events(interval,int) RETURNS int LANGUAGE plpgsql AS 'BEGIN RETURN 0; END';
        CREATE TABLE app_private.database_maintenance_config(id int, terminal_recipient_retention interval, delete_batch_size int, snapshot_retention interval, run_retention interval, cron_log_retention interval, outbound_event_retention interval, inquiry_event_retention interval, event_delete_batch_size int);
        INSERT INTO app_private.database_maintenance_config VALUES(1,'1 day',50000,'30 days','30 days','7 days','30 days','90 days',20000);
        CREATE FUNCTION public.tokko_accounts_ready() RETURNS boolean LANGUAGE sql AS 'SELECT true'`);
    // orphan echo 8 days old (deletable), orphan echo 2 days old (grace keeps), qualified echo (inbound precedes),
    // campaign echo (other kinds untouched), fresh orphan kept, second-contact orphan 8 days old (deletable)
    await db.exec(`
        INSERT INTO pages(name) VALUES('p');
        INSERT INTO contacts(page_id) SELECT id FROM pages;
        INSERT INTO contacts(page_id) SELECT id FROM pages;
        INSERT INTO tokko_inquiry_events(page_id,contact_id,event_key,message_id,kind,source,occurred_at) VALUES
         ((SELECT min(id) FROM pages),(SELECT min(id) FROM contacts),'m:orphan-old','orphan-old','outbound','messenger',now()-interval '8 days'),
         ((SELECT min(id) FROM pages),(SELECT min(id) FROM contacts),'m:orphan-fresh','orphan-fresh','outbound','messenger',now()-interval '2 days'),
         ((SELECT min(id) FROM pages),(SELECT min(id) FROM contacts),'m:in','in','inbound','messenger',now()-interval '3 days'),
         ((SELECT min(id) FROM pages),(SELECT min(id) FROM contacts),'m:reply','reply','outbound','messenger',now()-interval '2 days'),
         ((SELECT min(id) FROM pages),(SELECT min(id) FROM contacts),'m:camp','camp','outbound','campaign',now()-interval '8 days'),
         ((SELECT min(id) FROM pages),(SELECT max(id) FROM contacts),'m:no-in-2','no-in-2','outbound','messenger',now()-interval '8 days')`);
    await db.exec(readFileSync('database/migration_orphan_inquiry_echo_cleanup.sql', 'utf8'));
    const result = await db.query('SELECT app_private.run_database_maintenance()');
    console.log('maintenance:', JSON.stringify(result.rows[0].run_database_maintenance));
    const keys = (await db.query('SELECT event_key FROM tokko_inquiry_events ORDER BY event_key')).rows.map(r => r.event_key);
    console.log('remaining:', keys.join(', '));
    // Expect: orphans past the grace window deleted; grace-window orphan, inbound, its reply and
    // the campaign echo kept (the sweep only removes unqualified messenger echoes).
    assert.deepEqual(keys, ['m:camp', 'm:in', 'm:orphan-fresh', 'm:reply']);
    assert.equal(await scalar('SELECT rows_deleted FROM app_private.database_maintenance_runs'), 2);
    const priv = await db.query(`SELECT
        has_function_privilege('anon','public.cleanup_orphan_tokko_inquiry_events(interval,integer)','EXECUTE') AS anon,
        has_function_privilege('authenticated','public.cleanup_orphan_tokko_inquiry_events(interval,integer)','EXECUTE') AS authd`);
    assert.equal(priv.rows[0].anon, false, 'anon must not execute the cleanup');
    assert.equal(priv.rows[0].authd, false, 'authenticated must not execute the cleanup');
    console.log('orphan echo cleanup migration verified: grace window, episode preservation, batch accounting and readiness grants all pass.');
} finally {
    await db.close();
}
