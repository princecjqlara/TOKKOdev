// Read-only usage inventory. The explicit project guard prevents auditing the
// locally configured replacement project when the live app uses another one.
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import pg from 'pg';

export function validateUsageAuditTarget(env, expectedProject) {
    if (!/^[a-z0-9]{20}$/.test(expectedProject || '')) throw Error('Supply --expected-project with the intended Supabase project reference.');
    let api, sql;
    const connectionString = env.DATABASE_POOLER_URL_6543 || env.DATABASE_POOLER_URL_5432 || env.DATABASE_URL;
    try {
        api = new URL(env.NEXT_PUBLIC_SUPABASE_URL ?? env.SUPABASE_URL);
        sql = new URL(connectionString);
    } catch { throw Error('Valid Supabase API and PostgreSQL connection settings are required.'); }
    if (api.hostname !== `${expectedProject}.supabase.co`) throw Error('The configured Supabase API host does not match --expected-project. No database queries were run.');
    if (!['postgres:', 'postgresql:'].includes(sql.protocol) || !(sql.hostname === `db.${expectedProject}.supabase.co` ||
        sql.hostname.endsWith('.pooler.supabase.com') && decodeURIComponent(sql.username) === `postgres.${expectedProject}`)) {
        throw Error('The PostgreSQL connection does not match --expected-project. No database queries were run.');
    }
    return { project: expectedProject, connectionString };
}

// The hourly snapshots only retain the eight largest relations. A table
// entering or leaving that list must not be counted as growing from zero.
/**
 * @param {Array<{
 *   captured_at: string | Date,
 *   database_bytes: string | number,
 *   pending_recipient_count: string | number,
 *   largest_relations: Array<{schemaname: string, relname: string,
 *     total_bytes: string | number, live_tuple_estimate: string | number}>
 * }>} snapshots Newest first. A new installation may have fewer than two.
 */
export function compareHealthSnapshots(snapshots) {
    const [latest, prior] = snapshots;
    if (!latest || !prior) return null;
    const relations = [];
    for (const current of latest.largest_relations) {
        const previous = prior.largest_relations.find(row =>
            row.schemaname === current.schemaname && row.relname === current.relname);
        if (previous) relations.push({
            table: `${current.schemaname}.${current.relname}`,
            bytesChange: Number(current.total_bytes) - Number(previous.total_bytes),
            estimatedRowsChange: Number(current.live_tuple_estimate) - Number(previous.live_tuple_estimate)
        });
    }
    return {
        from: prior.captured_at, to: latest.captured_at,
        databaseBytesChange: Number(latest.database_bytes) - Number(prior.database_bytes),
        pendingRecipientsChange: Number(latest.pending_recipient_count) - Number(prior.pending_recipient_count),
        matchedTables: relations.sort((a, b) => b.bytesChange - a.bytesChange)
    };
}

async function main() {
    const expected = process.argv[process.argv.indexOf('--expected-project') + 1];
    const { project, connectionString } = validateUsageAuditTarget(process.env, expected);
    const report = { project, startedAt: new Date().toISOString(), readOnly: true, dataDeleted: 0, connectionChanged: false, connected: false, passed: false, stage: 'connect' };
    const db = new pg.Client({ connectionString, ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 8000, query_timeout: 8000 });
    db.on('error', () => {});
    try {
        await db.connect();
        report.connected = true;
        report.stage = 'begin_read_only';
        // Count both sides of an hourly move against the same snapshot.
        await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        await db.query("SET LOCAL statement_timeout='8s'");
        report.stage = 'database_size';
        report.database = (await db.query('WITH measured AS MATERIALIZED (SELECT pg_database_size(current_database()) AS bytes) SELECT bytes, pg_size_pretty(bytes) AS size FROM measured')).rows[0];
        const config = await db.query("SELECT to_regclass('app_private.database_maintenance_config') AS table_name");
        if (config.rows[0].table_name) {
            const { rows } = await db.query('SELECT warning_database_bytes, critical_database_bytes FROM app_private.database_maintenance_config WHERE id = 1');
            if (rows.length) {
                const bytes = Number(report.database.bytes);
                const warning = Number(rows[0].warning_database_bytes);
                const critical = Number(rows[0].critical_database_bytes);
                report.database.capacity = {
                    status: bytes >= critical ? 'critical' : bytes >= warning ? 'warning' : 'healthy',
                    warningBytes: warning, criticalBytes: critical,
                    bytesOverCritical: Math.max(0, bytes - critical),
                    bytesUntilCritical: Math.max(0, critical - bytes)
                };
            }
        }
        report.stage = 'table_metadata';
        report.largestTables = (await db.query(`SELECT s.schemaname AS schema,s.relname AS table,
            pg_total_relation_size(s.relid) AS total_bytes,pg_relation_size(s.relid) AS heap_bytes,pg_indexes_size(s.relid) AS index_bytes,
            s.n_live_tup AS estimated_rows,s.n_dead_tup AS estimated_dead_rows,s.last_vacuum,s.last_autovacuum,
            s.seq_scan,s.idx_scan,s.n_tup_ins,s.n_tup_upd,s.n_tup_del
            FROM pg_stat_user_tables s WHERE s.schemaname IN('public','app_private','cron','net')
            ORDER BY pg_total_relation_size(s.relid) DESC LIMIT 30`)).rows;
        // Optional counts scan storage, so keep the normal inventory cheap.
        if (process.argv.includes('--message-history')) {
            report.stage = 'message_history';
            const { rows: [state] } = await db.query(`SELECT
                to_regclass('app_private.campaign_message_blocks') IS NOT NULL AS blocks_available,
                EXISTS(SELECT FROM app_private.schema_migrations WHERE version='20261214_002') AS packing_enabled,
                EXISTS(SELECT FROM app_private.schema_migrations WHERE version='20261214_007') AS dense_packing_enabled`);
            const { rows: [raw] } = await db.query(`SELECT
                count(*)::int AS raw_campaign_messages,
                count(*) FILTER (WHERE created_at < now()-interval '1 hour')::int AS eligible_to_pack,
                count(*) FILTER (WHERE created_at >= now()-interval '24 hours')::int AS raw_last_day
                FROM public.outbound_message_events WHERE source_type='campaign'`);
            const packed = state.blocks_available ? (await db.query(`SELECT count(*)::int AS blocks,
                coalesce(sum(cardinality(message_keys)),0)::int AS packed_messages,
                round(avg(cardinality(message_keys)) FILTER (WHERE latest_created_at>=now()-interval '6 hours'),2)
                    AS mean_messages_per_recent_block
                FROM app_private.campaign_message_blocks`)).rows[0] : { blocks: 0, packed_messages: 0 };
            report.messageHistory = { ...state, ...raw, ...packed,
                campaign_entries: raw.raw_campaign_messages + packed.packed_messages };
        }
        if (process.argv.includes('--background')) {
            report.stage = 'background';
            report.lastInterval = compareHealthSnapshots((await db.query(`SELECT captured_at,database_bytes,
                pending_recipient_count,largest_relations FROM app_private.database_health_snapshots
                ORDER BY captured_at DESC,id DESC LIMIT 2`)).rows);
            report.background = (await db.query(`SELECT
                (SELECT count(*)::int FROM public.campaigns
                    WHERE status='sending' AND background_delivery_enabled) AS background_campaigns,
                (SELECT count(*)::int FROM public.page_contact_imports
                    WHERE status IN ('queued','running')) AS unfinished_imports,
                (SELECT count(*)::int FROM public.page_contact_imports WHERE status='blocked') AS blocked_imports,
                (SELECT count(*)::int FROM public.page_contact_imports WHERE status IN ('queued','running')
                    AND last_error IS NOT NULL) AS unfinished_imports_with_errors,
                (SELECT count(*)::int FROM public.campaign_delivery_failures
                    WHERE failed_at>=now()-interval '1 hour') AS recipient_failures_1h,
                (SELECT count(*)::int FROM public.pages WHERE messaging_auto_tag_enabled) AS auto_tag_pages,
                (SELECT max(started_at) FROM app_private.database_maintenance_runs
                    WHERE status='success') AS last_successful_maintenance,
                (SELECT count(*)::int FROM app_private.database_maintenance_runs
                    WHERE started_at>=now()-interval '24 hours' AND status='failed') AS maintenance_failures_24h,
                count(*)::int AS inquiry_events_recorded_1h,
                count(*) FILTER (WHERE occurred_at<recorded_at-interval '10 minutes')::int AS recorded_over_10m_late_1h,
                count(*) FILTER (WHERE kind='inbound')::int AS inbound_recorded_1h,
                count(*) FILTER (WHERE source='campaign')::int AS campaign_recorded_1h
                FROM public.tokko_inquiry_events WHERE recorded_at>=now()-interval '1 hour'`)).rows[0];
        }
        if (process.argv.includes('--worker-usage')) {
            report.stage = 'worker_usage';
            // pg_net only retains recent responses. Group an allowlist of paths
            // and never export headers, response contents or customer identifiers.
            if ((await db.query("SELECT to_regclass('net._http_response') IS NOT NULL AS available")).rows[0].available) {
                report.workerUsage = (await db.query(`WITH responses AS (
                    SELECT headers->>'x-matched-path' AS route, created, status_code, timed_out
                    FROM net._http_response WHERE created>=now()-interval '1 hour'
                )
                SELECT route,count(*)::int AS responses_1h,
                    count(*) FILTER (WHERE status_code BETWEEN 200 AND 299 AND NOT coalesce(timed_out,false))::int AS ok_1h,
                    count(*) FILTER (WHERE status_code=503)::int AS unavailable_1h,
                    max(created) AS last_response
                FROM responses WHERE route IN ('/api/cron/sync','/api/cron/messaging-auto-tag',
                    '/api/cron/campaign-scheduled','/api/cron/exports')
                GROUP BY route ORDER BY route`)).rows;
            }
            report.failureStorage = (await db.query(`SELECT pg_indexes_size(relid) AS index_bytes,
                pg_relation_size(relid) AS heap_bytes,n_dead_tup AS estimated_dead_rows,last_autovacuum
                FROM pg_stat_user_tables WHERE relid='public.campaign_delivery_failures'::regclass`)).rows[0];
            report.audienceOverlap = (await db.query(`WITH active AS MATERIALIZED (
                SELECT id,page_id FROM public.campaigns WHERE status='sending' AND background_delivery_enabled
            ), shared_pages AS (
                SELECT page_id FROM active GROUP BY page_id HAVING count(*)>1
            ), shared_contacts AS (
                SELECT a.page_id,r.contact_id FROM active a JOIN shared_pages USING(page_id)
                JOIN public.campaign_recipients r ON r.campaign_id=a.id
                WHERE r.status IN ('pending','processing') GROUP BY a.page_id,r.contact_id HAVING count(*)>1
            )
            SELECT count(DISTINCT page_id)::int AS pages_with_overlap,count(*)::int AS contacts_in_multiple_queues
            FROM shared_contacts`)).rows[0];
        }
        report.stage = 'connection_metadata';
        report.connections = (await db.query(`SELECT state,count(*)::int AS count FROM pg_stat_activity
            WHERE datname=current_database() AND backend_type='client backend' GROUP BY state`)).rows;
        report.stage = 'schedule_metadata';
        const cron = (await db.query("SELECT to_regclass('cron.job') IS NOT NULL AS available")).rows[0].available;
        if (cron) report.schedules = (await db.query('SELECT jobname,schedule,active FROM cron.job ORDER BY jobname LIMIT 50')).rows;
        if (cron && report.background) {
            report.jobHealth = (await db.query(`SELECT j.jobname,
                max(r.end_time) FILTER (WHERE r.status='succeeded') AS last_success_24h,
                count(*) FILTER (WHERE r.status='failed')::int AS failed_runs_24h
                FROM cron.job j LEFT JOIN cron.job_run_details r ON r.jobid=j.jobid
                    AND r.start_time>=now()-interval '24 hours'
                WHERE j.jobname LIKE 'tokko-%' AND j.active GROUP BY j.jobname ORDER BY j.jobname`)).rows;
        }
        await db.query('ROLLBACK');
        report.passed = report.database.capacity?.status !== 'critical';
        report.stage = 'complete';
    } catch (error) {
        // Closing the client also ends its read-only transaction. Avoid issuing
        // another query when the connection or pool is already timing out.
        report.errorCode = typeof error.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(error.code) ? error.code
            : /timeout|timed out/i.test(error.message || '') ? 'AUDIT_TIMEOUT' : 'AUDIT_CONNECTION_OR_QUERY_FAILED';
    } finally { await db.end().catch(() => {}); }
    await fs.mkdir('.vercel/usage-audit', { recursive: true });
    const receipt = `.vercel/usage-audit/${project}-${Date.now()}.json`;
    await fs.writeFile(receipt, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ ...report, receipt }));
    if (!report.passed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    await main().catch(() => { console.error('Usage audit refused: verify --expected-project and matching API/SQL settings. No cleanup was performed.'); process.exitCode = 1; });
}
