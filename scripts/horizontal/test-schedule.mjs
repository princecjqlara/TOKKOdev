// Local only. No production URLs are contacted or credentials loaded.
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { handleBalance, maintenanceTick } from '../../supabase/functions/horizontal-balance/runner.mjs';
import { twoStoreTargets } from './placement.mjs';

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
        if (typeof statement === 'object') {
            assert(statement.query_timeout > 0 && statement.query_timeout <= 8500);
            statement=statement.text;
        }
        if (statement.startsWith('SET ')) return;
        if (statement.includes('try_advisory_lock')) return { rows: [{ locked: true }] };
        if (statement.includes('take_balance_request')) return { rows: [{ id: null }] };
        throw Error('Unexpected request');
    }
}
const send = (headers, method = 'POST') => handleBalance(new Request(url, { headers, method }), config, FixtureClient);
try {
    const slots = Array.from({ length: 4096 }, (_, bucket) => ({ bucket, node: 'primary', n: 0, queued: 0 }));
    assert.equal(twoStoreTargets(slots).size, 2048);
    slots[0].n = slots[1].n = 10;
    slots[0].queued = slots[1].queued = 3;
    const plan = twoStoreTargets(slots);
    assert.equal(plan.size, 2048);
    assert.notEqual(plan.has(0), plan.has(1));
    for (const record of slots.slice(0,100)) if (plan.has(record.bucket)) record.node='db2';
    assert.deepEqual(twoStoreTargets(slots), plan);
    assert.deepEqual(twoStoreTargets(slots, [...plan]), plan);
    assert.throws(() => twoStoreTargets(slots, Array(2048).fill(1)), /Invalid target/);
    assert.throws(() => twoStoreTargets(slots, [-1,...[...plan].slice(1)]), /Invalid target/);
    const loaded = slots.map(({bucket, node}) => ({bucket, node, n: 45 + bucket%55, queued: Math.floor(bucket/3)%40}));
    const assignments = twoStoreTargets(loaded);
    for (const key of ['n','queued']) {
        const diff = loaded.reduce((total,r) => total + (assignments.has(r.bucket) ? r[key] : -r[key]), 0);
        assert(Math.abs(diff)<=1);
    }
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
    for (const file of ['bootstrap', 'coordinator', 'relations', 'store', 'queue']) await db.exec(sql(file));
    await db.exec("CREATE TABLE horizontal.dispatch_holds(member_key bytea PRIMARY KEY)");
    // Mimic RLS inherited from public tables. A permissive PUBLIC policy
    // cannot accidentally reveal rows to the new login outside its window.
    await db.exec(`ALTER TABLE horizontal.contacts ENABLE ROW LEVEL SECURITY;
        CREATE POLICY old_access ON horizontal.contacts FOR ALL TO PUBLIC USING(true) WITH CHECK(true);
        ALTER TABLE horizontal.campaign_recipients ENABLE ROW LEVEL SECURITY;
        CREATE POLICY legacy_restrict ON horizontal.campaign_recipients AS RESTRICTIVE TO authenticated USING(false);`);
    await db.exec('BEGIN');
    await db.exec('CREATE POLICY hides_rows ON horizontal.contacts AS RESTRICTIVE TO PUBLIC USING(false)');
    await assert.rejects(db.exec(sql('schedule')), /Review row security/);
    await db.exec('ROLLBACK');
    await db.exec(sql('schedule'));
    assert.equal(await one("SELECT count(*)::int v FROM pg_policy WHERE polname IN ('old_access','legacy_restrict')"),2);
    assert.equal(await one('SELECT NOT active v FROM cron.job'), true);
    assert.equal(await one('SELECT period v FROM cron.job'), '* * * * *');
    assert.equal(await one("SELECT rolcanlogin v FROM pg_roles WHERE rolname='tokko_horizontal_balance'"), false);
    assert.equal(await one('SELECT horizontal.dispatch_balance() v'), null);
    await db.exec('SET ROLE service_role');
    await assert.rejects(db.query('SELECT horizontal.dispatch_balance()'), /permission denied/);
    await assert.rejects(db.query('SELECT * FROM horizontal.contacts'), /permission denied/);
    await db.exec('RESET ROLE');
    // Emulate an independent owner schema. Savepoints exercise successful
    // nested SQL calls only. test-move.mjs verifies crash boundaries with
    // actual separate databases.
    const peerSql = q => q.replace(/(?<!tokko\.)\bhorizontal\./g, 'peer.').replace(/SCHEMA horizontal\b/g, 'SCHEMA peer');
    for (const file of ['bootstrap', 'relations', 'store', 'queue']) await db.exec(peerSql(sql(file)));
    await db.exec(peerSql(sql('schedule').split('-- COORDINATOR ONLY')[0].replace(/CREATE ROLE .*?;/, '')));
    const fixed = Array.from({length:2048}, (_,i) => i*2+1);
    await db.exec(`INSERT INTO horizontal.owners(bucket,node,epoch,state)
        SELECT n,CASE WHEN n%2=1 AND n>=5 THEN 'db2' ELSE 'primary' END,1,'ready' FROM generate_series(0,4095)n;
        INSERT INTO horizontal.buckets SELECT bucket,epoch,true FROM horizontal.owners WHERE node='primary';
        INSERT INTO peer.buckets SELECT bucket,epoch,true FROM horizontal.owners WHERE node='db2';
        INSERT INTO horizontal.campaign_gates(campaign_id,page_id,generation,cooldown_until)
            VALUES(gen_random_uuid(),'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',7,now()+interval '1 day');
        INSERT INTO peer.campaign_gates SELECT * FROM horizontal.campaign_gates;
        INSERT INTO horizontal.contacts(page_id,psid,bucket)
            SELECT page_id,psid,1 FROM (SELECT page_id,n::text psid FROM horizontal.campaign_gates,generate_series(1,100000)n) s
            WHERE horizontal.bucket_for(page_id,psid)=1 LIMIT 1;
        INSERT INTO horizontal.campaign_recipients(campaign_id,contact_id)
            SELECT campaign_id,id FROM horizontal.campaign_gates,horizontal.contacts;`);
    assert.equal(await one('SELECT count(*)::int v FROM horizontal.campaign_recipients'),1);
    await db.exec('SET ROLE tokko_horizontal_balance');
    await assert.rejects(db.query('SELECT * FROM horizontal.contacts'), /pinned maintenance window/);
    await db.exec('RESET ROLE');
    await db.exec('BEGIN');
    await db.exec("UPDATE horizontal.owners SET state='moving',destination='db2' WHERE bucket=1");
    await db.query("UPDATE horizontal.balance_window SET window_id=$1,run_until=now()", [windowId]);
    await assert.rejects(db.query('UPDATE horizontal.balance_window SET window_id=NULL,run_until=NULL'), /unfinished transfer/);
    await db.exec('ROLLBACK');
    await assert.rejects(db.query('DELETE FROM horizontal.balance_window'), /Preserve the balance/);
    await db.query("UPDATE peer.balance_window SET window_id=$1,run_until=now()+interval '10 minutes'", [windowId]);
    await db.query("UPDATE horizontal.balance_window SET window_id=$1,run_until=now()-interval '1 minute'", [windowId]);
    assert.equal(await one('SELECT horizontal.dispatch_balance() v'), null);
    await assert.rejects(db.query('UPDATE horizontal.buckets SET active=false WHERE bucket=1'), /Maintenance window in progress/);
    await db.exec('UPDATE horizontal.balance_window SET window_id=NULL,run_until=NULL');
    await db.exec('UPDATE horizontal.buckets SET active=true WHERE bucket=1');
    await db.query("UPDATE horizontal.balance_window SET window_id=$1,run_until=now()+interval '10 minutes'", [windowId]);
    await db.query('UPDATE horizontal.balance_window SET db2_buckets=$1',[fixed]);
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
    await db.exec("DELETE FROM public.page_contact_imports; INSERT INTO public.pages VALUES(now()+interval '2 minutes',NULL)");
    assert.equal(await take(), null);
    await db.exec("DELETE FROM public.pages; INSERT INTO cron.job(jobname) VALUES('tokko-campaign-delivery')");
    assert.equal(await take(), null);
    await db.exec("DELETE FROM cron.job WHERE jobname='tokko-campaign-delivery'; INSERT INTO horizontal.dispatch_holds VALUES ('hold')");
    assert.equal(await take(), null);
    await db.exec("DELETE FROM horizontal.dispatch_holds; SET SESSION AUTHORIZATION tokko_horizontal_balance");
    assert.equal(await one("SELECT NOT rolbypassrls AND NOT rolsuper v FROM pg_roles WHERE rolname=current_user"),true);
    await assert.rejects(db.query('SELECT * FROM horizontal.contacts'), /pinned maintenance window/);
    await assert.rejects(db.query('SELECT * FROM horizontal.campaign_recipients'), /pinned maintenance window/);
    assert.equal(await take(), windowId);
    assert.equal(await take(), null);
    await assert.rejects(db.query('UPDATE horizontal.owners SET epoch=2 WHERE bucket=0'), /Maintenance window closed|pinned maintenance window/);
    const owner = isPeer => ({ query: (statement, params) => {
        if (statement === 'BEGIN') statement = 'SAVEPOINT ' + (isPeer ? 'target' : 'source');
        if (statement === 'COMMIT') statement = 'RELEASE SAVEPOINT ' + (isPeer ? 'target' : 'source');
        if (statement === 'ROLLBACK') statement = 'ROLLBACK TO SAVEPOINT ' + (isPeer ? 'target' : 'source');
        return db.query(isPeer ? peerSql(statement) : statement,params);
    }});
    const clients = new Map([['primary', owner(false)], ['db2', owner(true)]]);
    assert.equal(await maintenanceTick(db, clients, windowId, Date.now()+10), 'deadline');
    await assert.rejects(maintenanceTick(db, clients, nonce), /Unsafe maintenance state/);
    const full = { query: (statement, params) => {
        if (statement.startsWith('SELECT pg_database_size')) return { rows: [{size:400_000_000}] };
        return clients.get('db2').query(statement, params);
    } };
    assert.equal(await maintenanceTick(db,new Map([...clients,['db2',full]]),windowId),'capacity-hold');
    assert.equal(await one("SELECT count(*)::int v FROM pg_class c WHERE c.relnamespace='horizontal'::regnamespace AND horizontal.balance_policy_ready(c.oid)"),13);
    assert.equal(await one('SELECT count(*)::int v FROM horizontal.contacts'),1);
    const mismatched = { query: (statement, params) => {
        if (statement.includes('AS controls')) return { rows: [{controls:'[]'}] };
        return clients.get('db2').query(statement, params);
    }};
    await assert.rejects(maintenanceTick(db, new Map([...clients,['db2',mismatched]]), windowId), /Unsafe maintenance state/);
    assert.equal(await one("SELECT count(*)::int v FROM horizontal.owners WHERE state<>'ready'"),0);
    assert.equal(await maintenanceTick(db, clients, windowId), 'moved');
    assert.equal(await one("SELECT count(*)::int v FROM horizontal.owners WHERE node='db2' AND epoch=2"),2);
    assert.equal(await one('SELECT count(*)::int v FROM horizontal.contacts'),0);
    assert.equal(await one("SELECT count(*)::int v FROM peer.campaign_recipients WHERE status='pending'"),1);
    assert.equal(await one('SELECT manual_stop AND NOT active AND cooldown_until>now() v FROM horizontal.campaign_gates'),true);
    assert.equal(await maintenanceTick(db, clients, windowId), 'balanced');
    await db.exec("UPDATE horizontal.owners SET state='moving',destination='db2' WHERE bucket=2");
    assert.equal(await maintenanceTick(db, clients, windowId), 'resumed');
    assert.equal(await one("SELECT state='ready' AND epoch=2 AND node='db2' v FROM horizontal.owners WHERE bucket=2"),true);
    await db.exec('UPDATE horizontal.owners SET epoch=2 WHERE bucket=0');
    await assert.rejects(maintenanceTick(db, clients, windowId), /Unsafe maintenance state/);
    await db.query("SELECT set_config('tokko.balance_window',$1,false)",[nonce]);
    await assert.rejects(db.query('SELECT * FROM peer.contacts'), /pinned maintenance window/);
    await assert.rejects(db.query('DELETE FROM peer.campaign_recipients'), /Maintenance window closed|pinned maintenance window/);
    console.log('PASS inherited RLS, signed schedule, bounded multi-bucket migration, sparse target, replay, Stops, dispatch holds, cooldowns, leases, stale and expired windows');
} catch (error) {
    console.error(error.message, error.where, error.query?.slice(0,350), error.stack?.split('\n').filter(line => line.includes('test-schedule')).join('\n'));
    process.exitCode = 1;
} finally {
    await db.close();
}
