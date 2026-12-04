// Schema-only backup, transactional preflight and rollback verification.
// Never invokes a worker, imports contacts, sends messages, or exports raw rows.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import pg from 'pg';
import { validateUsageAuditTarget } from './audit-database-usage.mjs';

const args = process.argv.slice(2), apply = args.includes('--apply');
assert.equal(args.length, 3, 'Use --preflight or --apply with --expected-project <reference>');
assert.equal(args.filter(arg => ['--preflight', '--apply'].includes(arg)).length, 1);
const project = args[args.indexOf('--expected-project') + 1];
const metadata = JSON.parse(await fs.readFile('config/deployment.json', 'utf8'));
assert.equal(project, metadata.databaseProject, 'Use the maintained project metadata');
const { connectionString } = validateUsageAuditTarget(process.env, project);
const db = new pg.Client({ connectionString, ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 10000, query_timeout: 15000 });
db.on('error', () => {});
const report = { project, checkedAt: new Date().toISOString(), mode: apply ? 'apply' : 'preflight',
    stage: 'connect', checks: 0, committed: false, rollbackVerified: false, customerMessagesSent: 0, workerInvocations: 0 };
const check = (condition, code) => { if (!condition) throw Object.assign(new Error(code), { code }); report.checks++; };
const hash = value => createHash('sha256').update(value).digest('hex');
const normalize = value => value.replace(/\s+/g, ' ').trim();
const functionSpecs = [
    ['public.finish_contact_import_slice(uuid,uuid,jsonb,text,text)', 'migration_durable_contact_import.sql'],
    ['public.record_tokko_inquiry_events(uuid,uuid,jsonb,boolean)', 'migration_inquiry_insights.sql'],
    ['app_private.tokko_capture_outbound_insight()', 'migration_inquiry_insights.sql']
];
const migrationSpecs = [
    ['20261204_001', 'migration_efficient_ingestion.sql'],
    ['20261204_002', 'migration_worker_dispatch_backoff.sql'],
    ['20261204_003', 'migration_compact_outbound_indexes.sql'],
    ['20261204_004', 'migration_outbound_insight_completion.sql']
];
const migrations = await Promise.all(migrationSpecs.map(async ([version, filename]) => ({ version, filename,
    sql: (await fs.readFile(`database/${filename}`, 'utf8')).replace(/^BEGIN;\s*$/gm, '').replace(/^COMMIT;\s*$/gm, '') })));
const sourceBody = (source, signature) => {
    const name = signature.slice(0, signature.indexOf('('));
    const start = source.indexOf(`CREATE OR REPLACE FUNCTION ${name}(`);
    const bodyStart = source.indexOf('AS $$', start) + 5;
    check(start >= 0 && bodyStart >= 5, 'FUNCTION_SOURCE_NOT_FOUND');
    return normalize(source.slice(bodyStart, source.indexOf('$$;', bodyStart)));
};
const upgradeSources = signature => migrations.filter(migration => migration.sql.includes(
    `CREATE OR REPLACE FUNCTION ${signature.slice(0, signature.indexOf('('))}(`));
const expectedBody = signature => sourceBody(upgradeSources(signature).at(-1).sql, signature);
const functions = async () => {
    const result = [];
    for (const [signature] of functionSpecs) {
        const row = (await db.query('SELECT pg_get_functiondef(p.oid) definition,p.prosrc body FROM pg_proc p WHERE p.oid=$1::regprocedure', [signature])).rows[0];
        result.push({ signature, ...row });
    }
    return result;
};
const jobs = async () => (await db.query(`SELECT jobid,jobname,schedule,command,active FROM cron.job
 WHERE jobname IN ('tokko-campaign-delivery','tokko-messaging-auto-tag','tokko-saved-data-workers') ORDER BY jobname`)).rows;
const protectedState = async () => (await db.query(`SELECT
 md5(coalesce((SELECT jsonb_agg(jsonb_build_array(id,status,is_loop,background_delivery_enabled,sent_count,failed_count,
  scheduled_at,next_attempt_at) ORDER BY id)::text FROM public.campaigns),'[]')) AS campaigns,
 md5(coalesce((SELECT jsonb_agg(jsonb_build_array(id,campaign_delivery_owner,campaign_delivery_lease_until,
  campaign_delivery_cooldown_until,messaging_auto_tag_owner,messaging_auto_tag_lease_until) ORDER BY id)::text FROM public.pages),'[]')) AS leases`)).rows[0];
const indexNames = plan => {
    const names = [];
    const visit = node => { if (!node || typeof node !== 'object') return;
        if (node['Index Name']) names.push(node['Index Name']);
        for (const value of Object.values(node)) if (typeof value === 'object') Array.isArray(value) ? value.forEach(visit) : visit(value);
    };
    visit(plan);return names;
};
let before, beforeJobs, beforeState, installed;
try {
    await db.connect();
    report.stage = 'guard_current_schema';
    installed = new Set((await db.query('SELECT version FROM app_private.schema_migrations')).rows.map(row => row.version));
    check(['20261106_001', '20261111_004', '20261111_005', '20261120_001'].every(version => installed.has(version)), 'PREREQUISITE_MIGRATION_MISSING');
    before = await functions();beforeJobs = await jobs();beforeState = await protectedState();
    for (const [i, [signature, filename]] of functionSpecs.entries()) {
        const original = sourceBody(await fs.readFile(`database/${filename}`, 'utf8'), signature);
        const compatible = upgradeSources(signature).map(migration => sourceBody(migration.sql, signature));
        check([original, ...compatible].includes(normalize(before[i].body)), 'FUNCTION_BASELINE_DIVERGED');
    }
    check(beforeJobs.length === 3, 'EXPECTED_WORKER_JOBS_MISSING');
    check(beforeJobs.every(job => /net\.http_get|app_private\.dispatch_tokko_worker/.test(job.command)), 'WORKER_BASELINE_DIVERGED');
    const index = (await db.query(`SELECT pg_get_indexdef(c.oid) definition,pg_relation_size(c.oid)::bigint bytes
      FROM pg_class c WHERE c.oid=to_regclass('public.idx_outbound_message_events_page_message')`)).rows[0] || null;
    report.redundantIndexBytes = Number(index?.bytes || 0);
    const sample = (await db.query('SELECT page_id,message_id FROM public.outbound_message_events LIMIT 1')).rows[0];
    await fs.mkdir('.vercel/backups', { recursive: true });
    const prefix = `.vercel/backups/performance-upgrade-${Date.now()}`;
    report.backup = prefix + '.json';
    await fs.writeFile(report.backup, JSON.stringify({ project, functions: before.map(({ signature, definition }) => ({ signature, definition })),
        jobs: beforeJobs, index, installedVersions: [...installed] }, null, 2));
    const quote = value => "'" + value.replaceAll("'", "''") + "'";
    const missing = migrations.filter(migration => !installed.has(migration.version));
    const rollback = ['-- Private schema-only rollback. No customer rows are removed.', 'BEGIN;', "SET LOCAL lock_timeout='3s';",
        ...before.map(fn => fn.definition + ';'),
        ...beforeJobs.map(job => `SELECT cron.alter_job(${job.jobid},command:=${quote(job.command)});`), 'COMMIT;',
        ...(index ? [index.definition.replace('CREATE INDEX ', 'CREATE INDEX CONCURRENTLY IF NOT EXISTS ') + ';'] : []),
        ...(missing.length ? [`DELETE FROM app_private.schema_migrations WHERE version IN (${missing.map(m => quote(m.version)).join(',')});`] : [])];
    await fs.writeFile(prefix + '-rollback.sql', rollback.join('\n\n'));

    await db.query("BEGIN;SET LOCAL lock_timeout='3s';SET LOCAL statement_timeout='12s'");
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('tokko_performance_upgrade',0))");
    await db.query('SAVEPOINT before_upgrade');
    const install = async () => { for (const migration of missing) await db.query(migration.sql); };
    const verify = async () => {
        const currentFunctions = await functions();
        check(currentFunctions.every((fn, i) => normalize(fn.body) === expectedBody(functionSpecs[i][0])), 'OPTIMIZED_FUNCTION_MISMATCH');
        const currentJobs = await jobs();
        check(currentJobs.every((job, i) => job.schedule === beforeJobs[i].schedule && job.active === beforeJobs[i].active &&
            job.command === beforeJobs[i].command.replaceAll('net.http_get', 'app_private.dispatch_tokko_worker')), 'WORKER_PREDICATES_CHANGED');
        check((await db.query("SELECT to_regclass('public.idx_outbound_message_events_page_message') IS NULL value")).rows[0].value, 'REDUNDANT_INDEX_RETAINED');
        if (sample) {
            const plan = (await db.query('EXPLAIN (FORMAT JSON) SELECT source_type,actor_user_id FROM public.outbound_message_events WHERE page_id=$1 AND message_id=$2',
                [sample.page_id, sample.message_id])).rows[0]['QUERY PLAN'];
            report.messageLookupIndexes = indexNames(plan);
            check(report.messageLookupIndexes.some(name => /message_id/.test(name)), 'MESSAGE_LOOKUP_INDEX_MISSING');
        }
        check(JSON.stringify(await protectedState()) === JSON.stringify(beforeState), 'PROTECTED_STATE_CHANGED');
        for (const [signature] of functionSpecs.slice(0, 2)) for (const role of ['anon', 'authenticated']) {
            check(!(await db.query('SELECT has_function_privilege($1,$2,\'EXECUTE\') value', [role, signature])).rows[0].value, 'PUBLIC_RPC_PERMISSION_CHANGED');
        }
    };
    report.stage = 'transactional_preflight';
    await install();await verify();
    await db.query('ROLLBACK TO SAVEPOINT before_upgrade');
    check((await functions()).every((fn, i) => hash(fn.definition) === hash(before[i].definition)), 'FUNCTION_ROLLBACK_FAILED');
    check(JSON.stringify(await jobs()) === JSON.stringify(beforeJobs), 'SCHEDULER_ROLLBACK_FAILED');
    check((await db.query("SELECT to_regclass('public.idx_outbound_message_events_page_message') IS NOT NULL value")).rows[0].value === Boolean(index), 'INDEX_ROLLBACK_FAILED');
    report.rollbackVerified = true;
    if (apply) { report.stage = 'apply_missing_migrations';await install();await verify();await db.query('COMMIT');report.committed = true; }
    else await db.query('ROLLBACK');
    report.appliedVersions = apply ? missing.map(migration => migration.version) : [];
    report.pendingVersions = apply ? [] : missing.map(migration => migration.version);
    report.databaseBytes = Number((await db.query('SELECT pg_database_size(current_database()) bytes')).rows[0].bytes);
    report.passed = true;report.stage = 'complete';
} catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    report.passed = false;report.errorCode = error.code || 'UPGRADE_REFUSED';process.exitCode = 1;
} finally {
    await db.end().catch(() => {});
    await fs.mkdir('.vercel/usage-audit', { recursive: true });
    const receipt = `.vercel/usage-audit/performance-upgrade-${Date.now()}.json`;
    await fs.writeFile(receipt, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ ...report, receipt }));
}
