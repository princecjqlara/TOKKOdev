import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import pg from 'pg';
import { validateUsageAuditTarget } from './audit-database-usage.mjs';

const [mode, flag, project] = process.argv.slice(2);
assert.ok(['--preflight', '--apply'].includes(mode) && flag === '--expected-project');
assert.equal(project, JSON.parse(await readFile('config/deployment.json', 'utf8')).databaseProject);
const { connectionString } = validateUsageAuditTarget(process.env, project);
const db = new pg.Client({ connectionString, ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 8000 });
const version = '20261204_006';
const migration = (await readFile('database/migration_shared_host_recovery.sql', 'utf8'))
    .replace(/^BEGIN;\s*$/m, '').replace(/^COMMIT;\s*$/m, '');
const jobs = async () => (await db.query(`SELECT jobid,jobname,command,schedule,active,username FROM cron.job
    WHERE jobname IN ('tokko-campaign-delivery','tokko-messaging-auto-tag','tokko-saved-data-workers') ORDER BY jobid`)).rows;
const quote = value => "'" + value.replaceAll("'", "''") + "'";
const installed = async v => (await db.query('SELECT 1 FROM app_private.schema_migrations WHERE version=$1', [v])).rowCount === 1;
async function run() {
    await db.connect();
    await db.query("BEGIN; SET LOCAL lock_timeout='3s'; SET LOCAL statement_timeout='10s'");
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('tokko_shared_host_recovery',0))");
    if (await installed(version)) {
        await db.query('ROLLBACK');
        console.log('Shared recovery is already installed.');
        return;
    }
    assert.ok(await installed('20261204_002'));
    const before = await jobs();
    assert.equal(before.length, 3);
    const files = {
        'tokko-campaign-delivery': 'migration_campaign_worker_schedule.sql',
        'tokko-messaging-auto-tag': 'migration_messaging_auto_tag_schedule.sql',
        'tokko-saved-data-workers': 'migration_saved_data_worker_schedule.sql'
    };
    const normalize = sql => sql.trim().replace(/\s+/g, ' ');
    const hasRetention = await installed('20261204_005');
    for (const job of before) {
        const source = await readFile('database/' + files[job.jobname], 'utf8');
        let baseline = source.split('$worker$')[1].replaceAll('net.http_get', 'app_private.dispatch_tokko_worker');
        if (hasRetention && job.jobname === 'tokko-saved-data-workers') {
            baseline = baseline.replace(/\s+\)\s+\) worker;\s*$/, `
                ) OR EXISTS(SELECT 1 FROM public.conversation_export_jobs expired WHERE expired.expires_at<=NOW())
                  OR EXISTS(SELECT 1 FROM public.expired_conversation_export_objects(1))
                ) worker;`);
        }
        assert.ok(normalize(job.command) === normalize(baseline), 'Unknown installed worker predicates');
        assert.equal(job.username, 'postgres');
    }
    const prefix = '.vercel/backups/shared-host-recovery-' + Date.now();
    await mkdir('.vercel/backups', { recursive: true });
    await writeFile(prefix + '.json', JSON.stringify(before));
    const rollback = ['BEGIN;', "SET LOCAL lock_timeout='3s';",
        ...before.map(job => `SELECT cron.alter_job(${job.jobid},command:=${quote(job.command)});`),
        'DROP FUNCTION app_private.dispatch_tokko_worker_if_available(text,integer), app_private.tokko_host_due();',
        'DROP TABLE app_private.tokko_host_recovery;',
        `DELETE FROM app_private.schema_migrations WHERE version='${version}';`, 'COMMIT;'];
    const install = async () => {
        await db.query(migration);
        const after = await jobs();
        assert.deepEqual(after.map((job,i) => ({ ...job, command: before[i].command })), before);
        for (const job of after) {
            assert.ok(job.command.includes('app_private.dispatch_tokko_worker_if_available('));
            await db.query('EXPLAIN ' + job.command); // Plan only. Never invoke a sender.
        }
        assert.ok(await installed(version));
        return after;
    };
    await db.query('SAVEPOINT previous_state');
    const changed = await install();
    // Exercise the installed plans with the host asleep and a throwing HTTP
    // substitute. Check actual queue-table reads as well as dispatch count.
    await db.query("UPDATE app_private.tokko_host_recovery SET retry_at=now()+interval '1 hour'");
    await db.query(`CREATE FUNCTION pg_temp.reject_worker(url text,timeout_milliseconds integer)
        RETURNS SETOF bigint LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Unexpected dispatch'; END $$`);
    const checkScans = node => {
        if (node['Relation Name'] && node['Relation Name'] !== 'tokko_host_recovery') {
            assert.equal(node['Actual Loops'], 0, 'A sleeping scheduler scanned an eligibility table');
        }
        for (const child of node.Plans || []) checkScans(child);
    };
    for (const job of changed) {
        const inert = job.command.replaceAll('app_private.dispatch_tokko_worker_if_available(', 'pg_temp.reject_worker(');
        const { rows } = await db.query('EXPLAIN (ANALYZE, FORMAT JSON) ' + inert);
        checkScans(rows[0]['QUERY PLAN'][0].Plan);
    }
    const guards = changed.map(job => {
        const digest = createHash('md5').update(job.command).digest('hex');
        return `IF NOT EXISTS (SELECT 1 FROM cron.job WHERE jobid=${job.jobid} AND md5(command)='${digest}') THEN RAISE EXCEPTION 'Scheduler changed since backup'; END IF;`;
    });
    rollback.splice(2, 0, 'DO $$ BEGIN\n' + guards.join('\n') + '\nEND $$;');
    await writeFile(prefix + '-rollback.sql', rollback.join('\n'));
    await db.query(rollback.slice(2, -1).join('\n'));
    assert.deepEqual(await jobs(), before);
    assert.equal(await installed(version), false);
    await db.query('ROLLBACK TO SAVEPOINT previous_state');
    assert.deepEqual(await jobs(), before);
    assert.equal(await installed(version), false);
    assert.equal((await db.query("SELECT to_regclass('app_private.tokko_host_recovery') AS relation")).rows[0].relation, null);
    if (mode === '--apply') {
        await install();
        await db.query('COMMIT');
    } else {
        await db.query('ROLLBACK');
    }
    console.log(JSON.stringify({ project, version, mode, schedulesVerified: 3, rollbackVerified: true, workerInvocations: 0 }));
}
try { await run(); }
catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    console.error('Shared recovery was not confirmed:', error.code || error.name);
    process.exitCode = 1;
} finally { await db.end(); }
