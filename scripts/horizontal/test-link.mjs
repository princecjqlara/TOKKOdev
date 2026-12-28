// Disposable role and catalog tests. A handlerless FDW cannot open a network connection.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
const require = createRequire(resolve(process.env.TOKKO_TEST_TOOLS || 'outputs/campaign-scale-tools/package.json'));
const { PGlite } = require('@electric-sql/pglite');
const db = await PGlite.create();
const sql = name => readFileSync(new URL('../../database/horizontal/' + name + '.sql', import.meta.url), 'utf8');
const [owner, coordinator] = sql('link').split('-- COORDINATOR ONLY');
const rows = async (q, args = []) => (await db.query(q,args)).rows;
const testRef = 'x'.repeat(20);
const commands = ['write_batch','recipient_batch','claim_batch','write_insight','mutate'].sort();
const reads = ['contacts','contact_tags','workflow_automation_states','campaign_recipients',
    'campaign_delivery_failures','contact_interaction_hourly_stats','tokko_inquiry_events',
    'outbound_message_events'].map(name => 'live_' + name);
const all = [...reads,...commands].sort();
const imported = coordinator.match(/IMPORT FOREIGN SCHEMA horizontal LIMIT TO \(([^)]+)\) FROM SERVER tokko_horizontal_store INTO horizontal_peer;/);
const bind = async () => {
    await db.query("SELECT set_config('tokko.horizontal_link_secret',$1,true)",[randomBytes(32).toString('hex')]);
};
try {
    assert.deepEqual(imported[1].split(',').map(s => s.trim()).sort(),all);
    await db.exec(`
        CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
        CREATE SCHEMA app_private; CREATE SCHEMA tokko_store;
        CREATE TABLE tokko_store.identity(node text,version int,project text);
        INSERT INTO tokko_store.identity VALUES('db2',1,'${testRef}');
        CREATE TABLE app_private.shard_registry(node text,project text);
        INSERT INTO app_private.shard_registry VALUES('db2','${testRef}');
        CREATE FOREIGN DATA WRAPPER postgres_fdw NO HANDLER NO VALIDATOR;
        CREATE SERVER tokko_profile_store FOREIGN DATA WRAPPER postgres_fdw
            OPTIONS(host 'db.${testRef}.supabase.co',port '5432',dbname 'postgres',sslmode 'require',
                sslrootcert '/etc/ssl/certs/postgres/ca.crt');
    `);
    for (const file of ['bootstrap','relations','store','visible','queue','claims','write-owner','recipient-owner','insights']) {
        await db.exec(sql(file).split('-- COORDINATOR ONLY')[0]);
    }
    await db.exec(sql('mutations').split('-- COORDINATOR ONLY')[0]);
    await assert.rejects(db.exec(owner), /Invalid horizontal owner/);
    await db.exec('BEGIN');
    await bind();
    await db.exec(owner);
    await db.exec('COMMIT');
    const link = 'tokko_horizontal_link';
    assert.deepEqual(await rows(`SELECT rolcanlogin,rolinherit,rolconnlimit,rolsuper,rolbypassrls,rolcreaterole,rolcreatedb
        FROM pg_roles WHERE rolname=$1`,[link]),[{
        rolcanlogin:true,rolinherit:false,rolconnlimit:8,rolsuper:false,rolbypassrls:false,rolcreaterole:false,rolcreatedb:false
    }]);
    for (const [mode,expected] of [['SELECT',all],['INSERT',commands],['DELETE',[]],['UPDATE',[]]]) {
        const grants = await rows(`SELECT relname FROM pg_class WHERE relnamespace='horizontal'::regnamespace
            AND relkind IN ('v','r') AND has_table_privilege($1::name,oid,$2) ORDER BY relname`,[link,mode]);
        assert.deepEqual(grants.map(r=>r.relname),expected);
    }
    await db.exec('SET ROLE tokko_horizontal_link');
    await db.exec('SELECT * FROM horizontal.live_contacts');
    await assert.rejects(db.exec('SELECT * FROM horizontal.contacts'),/permission denied/);
    await db.exec('RESET ROLE');
    await db.exec('BEGIN');
    await bind();
    await assert.rejects(db.exec(coordinator),/Unverified horizontal owner/);
    await db.exec("ROLLBACK; ALTER SERVER tokko_profile_store OPTIONS (SET sslmode 'verify-full')");

    // Simulate only IMPORT. Execute the actual server, mapping, revocation
    // and column validation DDL against the disposable PostgreSQL catalog.
    const tables = [];
    for (const name of all) {
        const columns = await rows(`SELECT format('%I %s',attname,format_type(atttypid,atttypmod)) col
            FROM pg_attribute WHERE attrelid=$1::regclass AND attnum>0 AND NOT attisdropped ORDER BY attnum`,['horizontal.'+name]);
        tables.push(`CREATE FOREIGN TABLE horizontal_peer.${name} (${columns.map(r=>r.col).join(',')}) SERVER tokko_horizontal_store;`);
    }
    for (const [replacement,expected] of [
        [tables.slice(1).join('\n'),/Missing horizontal peer views/],
        [tables.join('\n').replace('campaign_id uuid','campaign_id text'),/layout mismatch/]
    ]) {
        await db.exec('BEGIN');
        await bind();
        await assert.rejects(db.exec(coordinator.replace(imported[0],replacement)),expected);
        await db.exec('ROLLBACK');
    }
    await db.exec('BEGIN');
    await bind();
    await db.exec(coordinator.replace(imported[0],tables.join('\n')));
    await db.exec('COMMIT');
    const [{srvoptions}] = await rows("SELECT srvoptions FROM pg_foreign_server WHERE srvname='tokko_horizontal_store'");
    for (const option of ['sslmode=verify-full','sslrootcert=/etc/ssl/certs/postgres/ca.crt',
        'host=db.'+testRef+'.supabase.co','dbname=postgres','port=5432','updatable=false','truncatable=false']) {
        assert(srvoptions.includes(option),option);
    }
    assert.deepEqual(await rows(`SELECT usename=current_user AS private_mapping FROM pg_user_mappings
        WHERE srvname='tokko_horizontal_store'`),[{private_mapping:true}]);
    assert.deepEqual((await rows(`SELECT relname FROM pg_foreign_table JOIN pg_class ON ftrelid=oid
        WHERE 'updatable=true'=ANY(ftoptions) ORDER BY relname`)).map(r=>r.relname),commands);
    for (const role of ['anon','authenticated','service_role']) {
        assert.deepEqual(await rows(`SELECT has_schema_privilege($1::name,'horizontal_peer','USAGE') AS peer,
            has_server_privilege($1::name,'tokko_horizontal_store','USAGE') AS server_access`,[role]),
            [{peer:false,server_access:false}]);
    }
    console.log('PASS horizontal link grants, TLS guards, private mapping, imported layouts and read-only defaults');
} catch (error) {
    console.error(error.message,error.stack?.split('\n').filter(line=>line.includes('test-link')).join('\n'));
    process.exitCode=1;
} finally { await db.close(); }
