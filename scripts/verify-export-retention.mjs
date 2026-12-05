import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(resolve('outputs/campaign-scale-tools/package.json'));
const { PGlite } = require('@electric-sql/pglite');
const db = await PGlite.create();
const scalar = async sql => Object.values((await db.query(sql)).rows[0])[0];
try {
    await db.exec(`CREATE SCHEMA cron; CREATE SCHEMA storage; CREATE SCHEMA app_private;
        CREATE ROLE service_role; CREATE ROLE anon; CREATE ROLE authenticated;
        CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
        CREATE TABLE storage.objects(bucket_id text,name text,created_at timestamptz);
        CREATE TABLE public.conversation_export_jobs(id int PRIMARY KEY,storage_prefix text,
            status text,claimed_at timestamptz,created_at timestamptz DEFAULT now(),expires_at timestamptz DEFAULT now()+interval '7 days');
        CREATE TABLE cron.job(jobid bigint, jobname text, command text);
        CREATE FUNCTION cron.alter_job(bigint, command text) RETURNS void LANGUAGE sql AS
            'UPDATE cron.job SET command=$2 WHERE jobid=$1';
        INSERT INTO cron.job VALUES (1,'tokko-saved-data-workers',$job$SELECT * FROM (SELECT 1 AS ready) gate
            CROSS JOIN LATERAL (SELECT 'https://tokkosystem.vercel.app/api/cron/exports'
            WHERE gate.ready = 1 AND EXISTS (SELECT 1 WHERE false)
            ) worker;$job$);
        INSERT INTO conversation_export_jobs(id,storage_prefix,status,created_at) VALUES
            (1,'u/1','completed',now()-interval '49 hours');`);
    await db.exec(readFileSync('database/migration_export_retention_48_hours.sql','utf8'));
    await db.exec(`INSERT INTO conversation_export_jobs(id,storage_prefix,status) VALUES (2,'u/2','failed');
        UPDATE conversation_export_jobs SET expires_at=now()+interval '1 year',created_at=now()+interval '1 day' WHERE id=2;
        INSERT INTO storage.objects VALUES ('conversation-exports','u/1/chunk',now()),
            ('conversation-exports','u/2/chunk',now()),('conversation-exports','u/orphan/chunk',now()-interval '49 hours'),
            ('other','u/1/chunk',now()-interval '49 hours');`);
    assert.equal(await scalar("SELECT bool_and(expires_at = created_at + interval '48 hours' AND created_at<=now()) FROM conversation_export_jobs"),true);
    const command=await scalar('SELECT command FROM cron.job');
    assert.equal((await db.query(command)).rows.length,1);
    assert.equal((await db.query(command.replace('1 AS ready','0 AS ready'))).rows.length,0);
    assert.deepEqual((await db.query('SELECT name FROM expired_conversation_export_objects() ORDER BY name')).rows.map(r=>r.name),['u/1/chunk','u/orphan/chunk']);
    assert.equal(await scalar('SELECT finish_expired_conversation_exports()'),0);
    await db.exec("DELETE FROM storage.objects WHERE bucket_id='conversation-exports' AND name<>'u/2/chunk'");
    assert.equal(await scalar('SELECT finish_expired_conversation_exports()'),1);
    assert.equal(await scalar('SELECT id FROM conversation_export_jobs'),2);
    assert.equal((await db.query(command)).rows.length,0);
    console.log('48-hour cap, legacy jobs, retries, worker gate, orphan cleanup and active export preservation passed.');
} finally {
    await db.close();
}
