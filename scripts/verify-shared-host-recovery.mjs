import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(resolve('outputs/campaign-scale-tools/package.json'));
const { PGlite } = require('@electric-sql/pglite');
const db = await PGlite.create();
const origin = 'https://tokkosystem.vercel.app/api/cron/';
const migration = file => readFileSync('database/' + file, 'utf8');
const rows = async (sql, args = []) => (await db.query(sql, args)).rows;
try {
    await db.exec(`
        CREATE SCHEMA app_private; CREATE SCHEMA net; CREATE SCHEMA cron;
        CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
        CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
        CREATE TABLE cron.job(jobid bigserial PRIMARY KEY,jobname text,command text);
        CREATE FUNCTION cron.alter_job(job_id bigint,command text) RETURNS void LANGUAGE sql
            AS $$ UPDATE cron.job SET command = alter_job.command WHERE jobid = job_id $$;
        CREATE TABLE net._http_response(id bigint PRIMARY KEY,status_code int,headers jsonb,timed_out boolean,error_msg text,created timestamptz DEFAULT now());
        CREATE TABLE net.requests(id bigserial PRIMARY KEY,url text);
        CREATE FUNCTION net.http_get(url text,timeout_milliseconds integer) RETURNS bigint LANGUAGE sql
            AS $$ INSERT INTO net.requests(url) VALUES($1) RETURNING id $$;
        CREATE SEQUENCE scans;
        INSERT INTO cron.job(jobname,command) VALUES
        ('tokko-messaging-auto-tag',$job$SELECT net.http_get(url := '${origin}messaging-auto-tag', timeout_milliseconds := 30000) FROM generate_series(1,3) WHERE nextval('scans') > 0;$job$),
        ('tokko-campaign-delivery',$job$SELECT net.http_get(url := '${origin}campaign-scheduled', timeout_milliseconds := 30000) WHERE nextval('scans') > 0;$job$),
        ('tokko-saved-data-workers',$job$SELECT net.http_get(url := worker.url, timeout_milliseconds := 90000) FROM (
            SELECT '${origin}sync' AS url WHERE EXISTS (SELECT 1 WHERE nextval('scans') > 0)
            UNION ALL SELECT '${origin}exports' WHERE EXISTS (SELECT 1 WHERE nextval('scans') > 0)
        ) worker;$job$);`);
    await db.exec(migration('migration_worker_dispatch_backoff.sql'));
    await db.exec(migration('migration_shared_host_recovery.sql'));
    const commands = await rows('SELECT command FROM cron.job ORDER BY jobid');
    const run = (i) => rows(commands[i].command);
    const respond = (id, code, header = '') => db.query(
        "INSERT INTO net._http_response(id,status_code,headers) VALUES($1,$2,jsonb_build_object('x-vercel-error',$3::text))",
        [id, code, header]);
    const latest = async () => (await rows('SELECT max(id) id FROM net.requests'))[0].id;
    const expire = () => db.exec("UPDATE app_private.tokko_host_recovery SET retry_at=now()-interval '1 minute' WHERE retry_at IS NOT NULL");
    const state = async () => (await rows('SELECT * FROM app_private.tokko_host_recovery'))[0];

    assert.equal((await run(0)).length, 1);
    await respond(await latest(), 200);
    assert.equal((await run(0)).length, 3);
    await respond(await latest(), 402); // Only the tag route backs off.
    assert.equal((await run(0)).length, 0);
    assert.equal((await run(1)).length, 1);
    await respond(await latest(), 402, 'DEPLOYMENT_DISABLED');
    assert.equal((await run(1)).length, 0);
    assert.ok((await state()).retry_at);
    const beforeScans = await rows('SELECT last_value FROM scans');
    for (const index of [0,1,2]) assert.equal((await run(index)).length, 0);
    assert.deepEqual(await rows('SELECT last_value FROM scans'), beforeScans);
    await expire();
    assert.equal((await run(2)).length, 1); // Two eligible routes, one probe.
    assert.equal((await run(1)).length, 0);
    await respond(await latest(), 402, 'DEPLOYMENT_DISABLED');
    assert.equal((await run(2)).length, 0);
    assert.equal((await state()).delay_minutes, 10);
    await expire();
    assert.equal((await run(2)).length, 1);
    await respond(await latest(), 402, 'DEPLOYMENT_DISABLED');
    await run(2);
    assert.equal((await state()).delay_minutes, 15);
    await expire();
    await db.exec("UPDATE app_private.worker_dispatch_state SET next_attempt_at=now(),last_request_id=NULL");
    assert.equal((await run(2)).length, 1);
    await respond(await latest(), 200);
    assert.ok((await run(2)).length >= 1);
    assert.equal((await state()).retry_at, null);
    await db.exec("UPDATE app_private.tokko_host_recovery SET retry_at=now(),probe_id=-1,probe_deadline=now()-interval '1 second'");
    await run(1);
    assert.equal((await state()).retry_at, null);
    console.log('Passed shared recovery, idle scan suppression, route isolation, healthy batch, and missing-response checks. HTTP was stubbed.');
} finally {
    await db.close();
}
