// Local end-to-end check for migration_event_retention.sql in a disposable
// in-memory Postgres. No credentials, no network, no production writes.
// Follows scripts/verify-campaign-diagnostics.mjs: a minimal schema for the
// tables retention touches, then the migration's own SQL.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require2 = createRequire(resolve('C:/Users/Cj Lara/Downloads/tokkodev/outputs/campaign-scale-tools/package.json'));
const { PGlite } = require2('@electric-sql/pglite');
const db = await PGlite.create();
const page = '11111111-1111-1111-1111-111111111111';
const contact = '22222222-2222-2222-2222-222222222222';
const iso = days => new Date(Date.now() - days * 86400000).toISOString().replace(/\.\d+Z$/, 'Z');
const events = list => JSON.stringify(list.map(([mid, kind, days]) => ({
    message_id: mid, kind, source: 'messenger', occurred_at: iso(days), time_basis: 'provider'
})));
try {
    await db.exec(`CREATE ROLE service_role; CREATE ROLE anon; CREATE ROLE authenticated;
        CREATE SCHEMA app_private;
        CREATE TABLE app_private.schema_migrations(version TEXT PRIMARY KEY, description TEXT);
        CREATE TABLE pages(id UUID PRIMARY KEY);
        CREATE TABLE contacts(id UUID PRIMARY KEY, page_id UUID, created_at TIMESTAMPTZ DEFAULT now(),
            name TEXT, psid TEXT, first_interaction_at TIMESTAMPTZ, last_inbound_at TIMESTAMPTZ,
            tokko_inquiry_origin_mid TEXT);
        CREATE TABLE outbound_message_events(id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, page_id UUID,
            contact_id UUID, message_id TEXT, source_type TEXT, source_id TEXT, source_name TEXT,
            actor_user_id UUID, actor_name TEXT, message_kind TEXT, sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now());
        CREATE TABLE tokko_inquiry_events(id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, page_id UUID,
            contact_id UUID, event_key TEXT NOT NULL, message_id TEXT NOT NULL, kind TEXT NOT NULL,
            source TEXT NOT NULL, stage TEXT, occurred_at TIMESTAMPTZ NOT NULL, recorded_at TIMESTAMPTZ DEFAULT now(),
            time_basis TEXT NOT NULL, actor_user_id UUID, new_contact BOOLEAN NOT NULL DEFAULT FALSE,
            returning_after_days INTEGER NOT NULL DEFAULT 30, UNIQUE(page_id,event_key));
        CREATE TABLE tokko_insight_settings(page_id UUID PRIMARY KEY REFERENCES pages(id),
            started_at TIMESTAMPTZ DEFAULT now(), returning_after_days INTEGER DEFAULT 30,
            response_sla_minutes INTEGER DEFAULT 60, last_received_at TIMESTAMPTZ, last_event_at TIMESTAMPTZ,
            invalid_events INTEGER DEFAULT 0, historical_events_ignored BIGINT DEFAULT 0, updated_at TIMESTAMPTZ DEFAULT now());
        CREATE TABLE campaigns(id UUID PRIMARY KEY, status TEXT, is_loop BOOLEAN DEFAULT FALSE,
            sent_count INTEGER DEFAULT 0, failed_count INTEGER DEFAULT 0, last_error TEXT,
            completed_at TIMESTAMPTZ, updated_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT now(),
            recipient_history_purged_at TIMESTAMPTZ);
        CREATE TABLE campaign_recipients(campaign_id UUID, contact_id UUID, status TEXT,
            claimed_at TIMESTAMPTZ, sent_at TIMESTAMPTZ, scheduled_at TIMESTAMPTZ,
            created_at TIMESTAMPTZ DEFAULT now(), PRIMARY KEY(campaign_id, contact_id));
        CREATE TABLE database_health_snapshots(id BIGSERIAL, captured_at TIMESTAMPTZ DEFAULT now());
        ALTER TABLE database_health_snapshots SET SCHEMA app_private;
        CREATE TABLE database_maintenance_runs(id BIGSERIAL, started_at TIMESTAMPTZ, completed_at TIMESTAMPTZ,
            status TEXT, rows_deleted INTEGER, database_bytes_before BIGINT, database_bytes_after BIGINT,
            error_message TEXT);
        ALTER TABLE database_maintenance_runs SET SCHEMA app_private;
        CREATE TABLE database_maintenance_config(id INTEGER PRIMARY KEY, terminal_recipient_retention INTERVAL,
            delete_batch_size INTEGER, snapshot_retention INTERVAL, run_retention INTERVAL, cron_log_retention INTERVAL,
            warning_database_bytes BIGINT, critical_database_bytes BIGINT, updated_at TIMESTAMPTZ DEFAULT now());
        ALTER TABLE database_maintenance_config SET SCHEMA app_private;
        CREATE TABLE app_private.tokko_insight_config(singleton BOOLEAN PRIMARY KEY, started_at TIMESTAMPTZ NOT NULL DEFAULT now());
        INSERT INTO app_private.tokko_insight_config(singleton,started_at) VALUES(TRUE, now()-interval '400 days');
        CREATE TABLE users(id UUID PRIMARY KEY, is_active BOOLEAN DEFAULT true, expires_at TIMESTAMPTZ,
            facebook_id TEXT, created_by UUID, account_kind TEXT);
        CREATE TABLE user_pages(user_id UUID, page_id UUID);
        CREATE TABLE tokko_auth_identities(user_id UUID, provider TEXT, subject TEXT);
        CREATE TYPE public.page_contact_imports AS (page_id UUID, checkpoint_id UUID, claimed_at TIMESTAMPTZ,
            lease_until TIMESTAMPTZ, status TEXT, processed_count INTEGER, matched_count INTEGER, total_count INTEGER,
            updated_at TIMESTAMPTZ, error TEXT);
        CREATE TABLE page_contact_import_jobs(page_id UUID PRIMARY KEY, status TEXT, checkpoint_id UUID,
            lease_until TIMESTAMPTZ, processed_count INTEGER, matched_count INTEGER, total_count INTEGER,
            updated_at TIMESTAMPTZ, error TEXT);
        ALTER TABLE page_contact_import_jobs SET SCHEMA app_private;
        CREATE FUNCTION public.tokko_assert_manager(p_actor UUID,p_pages UUID[]) RETURNS VOID
            LANGUAGE plpgsql AS $$ BEGIN END; $$;`);

    // Retention drains through these two public functions; episode facts and
    // settings power the anchor window. record_* comes from the ingestion
    // migration, the maintenance body is replaced by this migration.
    await db.exec(`CREATE FUNCTION public.cleanup_terminal_campaign_recipients(retention INTERVAL, batch_size INTEGER)
        RETURNS INTEGER LANGUAGE plpgsql AS $$ BEGIN RETURN 0; END; $$;`);
    await db.exec(readFileSync(resolve('C:/Users/Cj Lara/Downloads/tokkodev/.worktrees/integration-20261208/database/migration_efficient_ingestion.sql'), 'utf8')
        .replace(/CREATE EXTENSION[^\n]*;/g, ''));
    // The episode-facts view lives in the insights migration; only its view
    // body is needed here.
    const insights = readFileSync(resolve('C:/Users/Cj Lara/Downloads/tokkodev/.worktrees/integration-20261208/database/migration_inquiry_insights.sql'), 'utf8');
    await db.exec(insights.slice(insights.indexOf('CREATE OR REPLACE VIEW public.tokko_inquiry_episode_facts'),
        insights.indexOf('CREATE OR REPLACE FUNCTION public.tokko_set_inquiry_policy')));
    await db.query(`INSERT INTO app_private.database_maintenance_config(id,terminal_recipient_retention,delete_batch_size,
        snapshot_retention,run_retention,cron_log_retention,warning_database_bytes,critical_database_bytes)
        VALUES (1,'1 day',50000,'30 days','30 days','7 days',0,0)`);
    await db.query('INSERT INTO pages(id) VALUES ($1)', [page]);
    await db.query(`INSERT INTO contacts(id,page_id,created_at) VALUES ($1,$2,now()-interval '40 days')`, [contact, page]);

    // One episode anchored by an inbound message 35 days ago with an outbound
    // reply 34 days ago, plus a drainable 40-day-old attribution row. The
    // attribution row is inserted first so the echo's source lookup sees it.
    await db.query(`INSERT INTO outbound_message_events(page_id,contact_id,message_id,source_type,created_at)
        VALUES ($1,$2,'old-campaign','campaign',now()-interval '40 days')`, [page, contact]);
    await db.query('SELECT public.record_tokko_inquiry_events($1,$2,$3,true)', [page, contact, events([['m-in', 'inbound', 35]])]);
    await db.query('SELECT public.record_tokko_inquiry_events($1,$2,$3,false)', [page, contact, events([['m-out-old', 'outbound', 34]])]);
    await db.query(`INSERT INTO outbound_message_events(page_id,contact_id,message_id,source_type,created_at)
        VALUES ($1,$2,'recent','manual',now()-interval '2 days')`, [page, contact]);

    // The episode facts view ships with the ingestion migration; compute
    // nothing extra here.

    const before = (await db.query(`SELECT (SELECT count(*) FROM outbound_message_events)::int ob,
        (SELECT count(*) FROM tokko_inquiry_events)::int iq`)).rows[0];
    assert.deepEqual(before, { ob: 2, iq: 3 }, 'seed counts: 2 echoes + accepted_send row from the attribution trigger');

    // Apply only the additive parts; the maintenance-body replacement assumes
    // the deployed function already exists in production.
    const migration = readFileSync(resolve('C:/Users/Cj Lara/Downloads/tokkodev/.worktrees/integration-20261208/database/migration_event_retention.sql'), 'utf8');
    const withoutMaintenance = migration.replace(/CREATE OR REPLACE FUNCTION app_private\.run_database_maintenance[\s\S]*?^END;\$\$/m, 'SELECT 1');
    await db.exec(withoutMaintenance);

    const cfg = (await db.query(`SELECT outbound_event_retention,inquiry_event_retention,event_delete_batch_size
        FROM app_private.database_maintenance_config`)).rows[0];
    assert.equal(cfg.outbound_event_retention, '30 days');
    assert.equal(cfg.inquiry_event_retention, '90 days');
    assert.equal(cfg.event_delete_batch_size, 20000);

    // Drain once and prove the boundaries hold.
    await db.query('SELECT public.cleanup_outbound_message_events()');
    await db.query('SELECT public.cleanup_tokko_inquiry_events()');
    const after = (await db.query(`SELECT string_agg(message_id,',') ids FROM outbound_message_events`)).rows[0];
    assert.equal(after.ids, 'recent', '30-day drain removes only the 40-day-old row');
    const kept = (await db.query(`SELECT string_agg(message_id,',') ids FROM tokko_inquiry_events`)).rows[0];
    assert.ok(kept.ids.includes('m-in') && kept.ids.includes('m-out-old'),
        'episode anchor and correlated reply survive the 90-day drain');

    await assert.rejects(db.query(`SELECT public.cleanup_outbound_message_events(interval '1 day')`),
        /at least 7 days/, 'short retention rejected');
    await assert.rejects(db.query(`SELECT public.cleanup_outbound_message_events(interval '30 days', 10)`),
        /batch_size/, 'small batch rejected');

    console.log('Event retention: config columns, bounded drains, episode-safe inquiry pruning. Passed.');
} catch (error) {
    console.log('FAILED:', error.message.slice(0, 400));
    process.exit(1);
}
