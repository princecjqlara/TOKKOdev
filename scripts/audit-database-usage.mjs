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
            s.n_live_tup AS estimated_rows,s.n_dead_tup AS estimated_dead_rows,s.seq_scan,s.idx_scan,s.n_tup_ins,s.n_tup_upd,s.n_tup_del
            FROM pg_stat_user_tables s WHERE s.schemaname IN('public','app_private','cron','net')
            ORDER BY pg_total_relation_size(s.relid) DESC LIMIT 30`)).rows;
        // Optional counts scan storage, so keep the normal inventory cheap.
        if (process.argv.includes('--message-history')) {
            report.stage = 'message_history';
            const { rows: [state] } = await db.query(`SELECT
                to_regclass('app_private.campaign_message_blocks') IS NOT NULL AS blocks_available,
                EXISTS(SELECT FROM app_private.schema_migrations WHERE version='20261214_002') AS packing_enabled`);
            const { rows: [raw] } = await db.query(`SELECT
                count(*)::int AS raw_campaign_messages,
                count(*) FILTER (WHERE created_at < now()-interval '1 hour')::int AS eligible_to_pack,
                count(*) FILTER (WHERE created_at >= now()-interval '24 hours')::int AS raw_last_day
                FROM public.outbound_message_events WHERE source_type='campaign'`);
            const packed = state.blocks_available ? (await db.query(`SELECT count(*)::int AS blocks,
                coalesce(sum(cardinality(message_keys)),0)::int AS packed_messages
                FROM app_private.campaign_message_blocks`)).rows[0] : { blocks: 0, packed_messages: 0 };
            report.messageHistory = { ...state, ...raw, ...packed,
                campaign_entries: raw.raw_campaign_messages + packed.packed_messages };
        }
        report.stage = 'connection_metadata';
        report.connections = (await db.query(`SELECT state,count(*)::int AS count FROM pg_stat_activity
            WHERE datname=current_database() AND backend_type='client backend' GROUP BY state`)).rows;
        report.stage = 'schedule_metadata';
        const cron = (await db.query("SELECT to_regclass('cron.job') IS NOT NULL AS available")).rows[0].available;
        if (cron) report.schedules = (await db.query('SELECT jobname,schedule,active FROM cron.job ORDER BY jobname LIMIT 50')).rows;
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
