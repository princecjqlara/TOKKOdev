import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import pg from 'pg';
import nextEnv from '@next/env';

nextEnv.loadEnvConfig(process.cwd(), true);
const config = JSON.parse(await fs.readFile('config/deployment.json', 'utf8'));
const oldOrigin = 'https://tokkosystem.vercel.app';
const newOrigin = 'https://tokkomessenger.vercel.app';
const version = '20261208_001';
const connection = new URL(process.env.DATABASE_POOLER_URL_5432);
assert.equal(config.productionOrigin, newOrigin);
assert.equal(config.databaseProject, 'ucirfbweulbvjxmvtiox');
assert(decodeURIComponent(connection.username).endsWith('.' + config.databaseProject));
assert(['--apply', '--preflight'].includes(process.argv[2]));
const client = new pg.Client({ connectionString: connection.href, ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 10000 });
const signatures = ['dispatch_tokko_worker(text,integer)', 'tokko_campaign_delivery()', 'tokko_messaging_auto_tag()', 'tokko_saved_data_workers()'].map(name => 'app_private.' + name);
const read = async (sql, args) => (await client.query(sql, args)).rows;
const prefix = origin => origin + '/api/cron/';
const definitions = async () => (await read('select pg_get_functiondef(sig::regprocedure) as def from unnest($1::text[]) with ordinality as t(sig,n) order by n', [signatures])).map(row => row.def);
const replaceOrigin = def => def.replaceAll(oldOrigin + '/', newOrigin + '/').replaceAll('tokkosystem[.]vercel[.]app/', 'tokkomessenger[.]vercel[.]app/');
async function switchOrigin(commit) {
    await client.query("begin; set local lock_timeout='4s'; set local statement_timeout='15s'");
    await client.query('lock table app_private.worker_dispatch_state, app_private.campaign_worker_configuration in share row exclusive mode');
    const before = await definitions();
    assert(before.every(def => def.includes('tokkosystem') && !def.includes('tokkomessenger')));
    const state = await read('select * from app_private.worker_dispatch_state where starts_with(url,$1) or starts_with(url,$2) order by url', [prefix(oldOrigin), prefix(newOrigin)]);
    assert(state.every(row => row.url.startsWith(prefix(oldOrigin))));
    const configRows = await read('select worker_url from app_private.campaign_worker_configuration where singleton');
    assert.deepEqual(configRows, [{ worker_url: prefix(oldOrigin) + 'campaign-scheduled' }]);
    if (commit) {
        await fs.mkdir('.vercel/backups', { recursive: true });
        await fs.writeFile('.vercel/backups/tokkomessenger-workers-' + Date.now() + '.json', JSON.stringify({ signatures, before, configRows, state }), { flag: 'wx' });
    }
    for (const def of before) await client.query(replaceOrigin(def));
    await client.query('update app_private.campaign_worker_configuration set worker_url=$1 where singleton', [prefix(newOrigin) + 'campaign-scheduled']);
    await client.query('update app_private.worker_dispatch_state set url=replace(url,$1,$2) where starts_with(url,$1)', [prefix(oldOrigin), prefix(newOrigin)]);
    await client.query('insert into app_private.schema_migrations(version,description) values($1,$2)', [version, 'Move installed TOKKO worker callbacks to tokkomessenger.vercel.app']);
    assert.deepEqual(await definitions(), before.map(replaceOrigin));
    const after = await read('select * from app_private.worker_dispatch_state where starts_with(url,$1) or starts_with(url,$2) order by url', [prefix(oldOrigin), prefix(newOrigin)]);
    assert.deepEqual(after, state.map(row => ({ ...row, url: row.url.replace(oldOrigin, newOrigin) })));
    await client.query(commit ? 'commit' : 'rollback');
}
try {
    await client.connect();
    const ledger = (await read('select version from app_private.schema_migrations')).map(row => row.version);
    assert(ledger.includes('20261205_004'));
    if (ledger.includes(version)) {
        assert((await definitions()).every(def => def.includes('tokkomessenger') && !def.includes('tokkosystem')));
        console.log('Worker origin migration already installed.');
    } else {
        const original = await definitions();
        await switchOrigin(false);
        assert.deepEqual(await definitions(), original);
        if (process.argv[2] === '--apply') await switchOrigin(true);
        console.log('Worker origin migration verified:', process.argv[2]);
    }
} catch (error) {
    await client.query('rollback').catch(() => {});
    console.error('Worker origin migration failed:', error.code || error.name);
    process.exitCode = 1;
} finally {
    await client.end();
}
