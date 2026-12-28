// Local only. No production URLs are contacted or credentials loaded.
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { handleBalance, maintenanceTick } from '../../supabase/functions/horizontal-balance/runner.mjs';

const require = createRequire(resolve(process.env.TOKKO_TEST_TOOLS || 'outputs/campaign-scale-tools/package.json'));
const { PGlite } = require('@electric-sql/pglite');
const { pgcrypto } = require('@electric-sql/pglite/contrib/pgcrypto');
const sql = name => readFileSync(new URL('../../database/horizontal/' + name + '.sql', import.meta.url), 'utf8');
const db = await PGlite.create({ extensions: { pgcrypto } });
const one = async (query, params = []) => (await db.query(query, params)).rows[0].v;
const key = randomBytes(32).toString('hex');
const origin = 'https://ucirfbweulbvjxmvtiox.supabase.co';
const url = origin + '/functions/v1/horizontal-balance';
const settings = {
    SUPABASE_URL: origin, TOKKO_BALANCE_KEY: key, TOKKO_BALANCE_ENABLED: '1',
    TOKKO_BALANCE_PRIMARY_PASSWORD: randomBytes(32).toString('hex'), TOKKO_BALANCE_CA: 'BEGIN CERTIFICATE'
};
const windowId = '00000000-0000-4000-8000-000000000001';
const config = name => settings[name];
let connects = 0, closes = 0;
class FixtureClient {
    constructor(options) {
        assert.equal(options.host, 'db.ucirfbweulbvjxmvtiox.supabase.co');
        assert.equal(options.ssl.rejectUnauthorized, true);
        assert.equal(options.user, 'tokko_horizontal_balance');
    }
    on() {}
    async connect() { connects++; }
    async end() { closes++; }
    async query(statement) {
        if (statement.startsWith('SET ')) return;
        if (statement.includes('try_advisory_lock')) return { rows: [{ locked: true }] };
        if (statement.includes('take_balance_request')) return { rows: [{ id: null }] };
        throw Error('Unexpected request');
    }
}
const send = (headers, method = 'POST') => handleBalance(new Request(url, { headers, method }), config, FixtureClient);
try {
    await db.exec(`
        CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
        CREATE SCHEMA cron; CREATE SCHEMA net; CREATE SCHEMA vault; CREATE SCHEMA extensions;
        CREATE EXTENSION pgcrypto WITH SCHEMA extensions;
        CREATE TABLE cron.job(jobid bigserial PRIMARY KEY,jobname text,period text,command text,active boolean DEFAULT true);
        CREATE FUNCTION cron.schedule(text,text,text) RETURNS bigint LANGUAGE sql AS
            'INSERT INTO cron.job(jobname,period,command) VALUES($1,$2,$3) RETURNING jobid';
        CREATE FUNCTION cron.alter_job(bigint,active boolean) RETURNS void LANGUAGE sql AS
            'UPDATE cron.job SET active=$2 WHERE jobid=$1';
        CREATE TABLE vault.decrypted_secrets(name text,decrypted_secret text);
        CREATE TABLE net.requests(url text,headers jsonb);
        CREATE FUNCTION net.http_post(url text,headers jsonb,body jsonb,timeout_milliseconds int)
            RETURNS bigint LANGUAGE sql AS 'INSERT INTO net.requests VALUES($1,$2) RETURNING 17::bigint';
        CREATE TABLE public.pages(campaign_delivery_lease_until timestamptz,messaging_auto_tag_lease_until timestamptz);
        CREATE TABLE public.page_contact_imports(lease_until timestamptz);
    `);
    for (const file of ['bootstrap', 'coordinator', 'relations', 'store', 'queue', 'schedule']) await db.exec(sql(file));
    assert.equal(await one('SELECT NOT active v FROM cron.job'), true);
    assert.equal(await one("SELECT rolcanlogin v FROM pg_roles WHERE rolname='tokko_horizontal_balance'"), false);
    assert.equal(await one('SELECT horizontal.dispatch_balance() v'), null);
    await db.exec('SET ROLE service_role');
    await assert.rejects(db.query('SELECT horizontal.dispatch_balance()'), /permission denied/);
    await db.exec('RESET ROLE');
    await db.exec("INSERT INTO horizontal.owners(bucket,node,epoch,state) SELECT n,'primary',1,'ready' FROM generate_series(0,4095)n");
    await db.exec('INSERT INTO horizontal.buckets SELECT bucket,epoch,true FROM horizontal.owners');
    await db.query("UPDATE horizontal.balance_window SET window_id=$1,run_until=now()+interval '10 minutes'", [windowId]);
    await assert.rejects(db.query('UPDATE horizontal.buckets SET active=false WHERE bucket=1'), /Maintenance window in progress/);
    await assert.rejects(db.query('SELECT horizontal.dispatch_balance()'), /no rows/);
    await db.query("INSERT INTO vault.decrypted_secrets VALUES('tokko_horizontal_balance_v1',$1)", [key]);
    assert.equal(Number(await one('SELECT horizontal.dispatch_balance() v')), 17);
    const { rows: [request] } = await db.query('SELECT * FROM net.requests');
    assert.equal(request.url, url);
    const headers = request.headers;
    assert.equal(JSON.stringify(headers).includes(key), false);
    const nonce = headers['x-tokko-nonce'];
    const issued = headers['x-tokko-issued'];
    const old = Number(issued) - 600;
    assert.equal((await send(headers, 'GET')).status, 401);
    assert.equal((await send({ ...headers, 'x-tokko-signature': '0'.repeat(64) })).status, 401);
    assert.equal((await send({ ...headers, 'x-tokko-issued': String(old),
        'x-tokko-signature': createHmac('sha256', key).update('horizontal-balance:' + old + ':' + nonce).digest('hex') })).status, 401);
    settings.TOKKO_BALANCE_ENABLED = '0';
    assert.equal((await send(headers)).status, 503);
    settings.TOKKO_BALANCE_ENABLED = '1';
    assert.equal(connects, 0);
    assert.equal((await send(headers)).status, 409);
    assert.equal(connects, 1);
    assert.equal(closes, 1);
    const take = () => one('SELECT horizontal.take_balance_request($1,$2) v', [nonce, issued]);
    await db.exec("INSERT INTO public.page_contact_imports VALUES(now()+interval '1 minute')");
    assert.equal(await take(), null);
    await db.exec('DELETE FROM public.page_contact_imports; SET ROLE tokko_horizontal_balance');
    assert.equal(await take(), windowId);
    assert.equal(await take(), null);
    // The second inventory is empty. Do not simulate cross-database commits
    // with nested PGlite transactions. test-move.mjs covers actual crash recovery.
    const remote = { query: async statement => {
        if (statement.includes('pg_database_size')) return { rows: [{ size: 1000, clear: true }] };
        if (statement.includes('GROUP BY b.bucket')) return { rows: [] };
        throw Error('Unexpected owner write');
    } };
    const clients = new Map([['primary', db], ['db2', remote]]);
    assert.equal(await maintenanceTick(db, clients, windowId), 'balanced');
    await assert.rejects(maintenanceTick(db, clients, nonce), /Unsafe maintenance state/);
    await db.exec('UPDATE horizontal.owners SET epoch=2 WHERE bucket=0');
    await assert.rejects(maintenanceTick(db, clients, windowId), /Unsafe maintenance state/);
    await db.exec("RESET ROLE; UPDATE horizontal.balance_window SET run_until=now()-interval '1 minute'");
    assert.equal(await one('SELECT horizontal.dispatch_balance() v'), null);
    await assert.rejects(db.query('UPDATE horizontal.buckets SET active=false WHERE bucket=1'), /Maintenance window in progress/);
    await db.exec('UPDATE horizontal.balance_window SET window_id=NULL,run_until=NULL');
    await db.exec('UPDATE horizontal.buckets SET active=false WHERE bucket=1');
    console.log('PASS disabled schedule, writer fence, signed one-use requests, leases and stale placement');
} catch (error) {
    console.error(error.message, error.where, error.stack?.split('\n').filter(line => line.includes('test-schedule')).join('\n'));
    process.exitCode = 1;
} finally {
    await db.close();
}
