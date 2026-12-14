// Disposable PostgreSQL with a scheduler stub. No requests or real cron jobs.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';

const require = createRequire(resolve(process.env.TOKKO_TEST_TOOLS || 'outputs/campaign-scale-tools/package.json'));
const { PGlite } = require('@electric-sql/pglite');
const db = await PGlite.create();
const sql = readFileSync('database/migration_reuse_worker_log_space.sql', 'utf8');
const jobs = async () => (await db.query('SELECT * FROM cron.job ORDER BY id')).rows;
try {
    await db.exec(`CREATE SCHEMA net; CREATE SCHEMA cron; CREATE SCHEMA app_private;
        CREATE TABLE net._http_response(id int PRIMARY KEY);
        CREATE TABLE cron.job_run_details(id int PRIMARY KEY);
        CREATE TABLE cron.job(id serial PRIMARY KEY, jobname text UNIQUE, schedule text, command text, active boolean DEFAULT true);
        CREATE FUNCTION cron.schedule(text,text,text) RETURNS integer LANGUAGE sql AS $$
            INSERT INTO cron.job(jobname,schedule,command) VALUES ($1,$2,$3) RETURNING id $$;
        CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
        INSERT INTO app_private.schema_migrations(version) VALUES ('20261214_004');
        SELECT cron.schedule('tokko-database-maintenance','17 * * * *','SELECT 1');
        INSERT INTO net._http_response SELECT generate_series(1,5000);
        INSERT INTO cron.job_run_details SELECT generate_series(1,5000);
        DELETE FROM net._http_response WHERE id<4900;
        DELETE FROM cron.job_run_details WHERE id<4500;`);
    const before = await jobs();
    await db.exec(sql.replace(/COMMIT;\s*$/, 'ROLLBACK;'));
    assert.deepEqual(await jobs(), before);
    await db.exec(sql);
    const after = await jobs();
    assert.deepEqual(after.slice(0,-1), before);
    const job = after.at(-1);
    assert.equal(job.jobname, 'tokko-worker-log-vacuum');
    assert.equal(job.schedule, '32 1,5,9,13,17,21 * * *');
    assert.equal(job.active, true);
    await db.exec(job.command);
    await db.exec(job.command);
    assert.deepEqual((await db.query(`SELECT (SELECT count(*)::int FROM net._http_response) responses,
        (SELECT count(*)::int FROM cron.job_run_details) runs`)).rows, [{ responses:101, runs:501 }]);
    await assert.rejects(db.exec(sql), /Review the worker log/);
    await db.exec('ROLLBACK');
    assert.deepEqual(await jobs(), after);
    console.log('Worker log vacuum passed. Existing jobs and unexpired records preserved.');
} finally { await db.close(); }
