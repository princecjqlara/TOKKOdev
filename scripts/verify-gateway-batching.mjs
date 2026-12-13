// Disposable integration checks. No real leases, accounts or provider requests.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const require = createRequire(resolve('outputs/campaign-scale-tools/package.json'));
const { PGlite } = require('@electric-sql/pglite');
const db = await PGlite.create();
const sql = name => readFileSync('database/' + name + '.sql', 'utf8');
const page = '10000000-0000-4000-8000-000000000001';
const owner = '10000000-0000-4000-8000-000000000002';
try {
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
        CREATE SCHEMA app_private;
        CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY, description text);
        INSERT INTO app_private.schema_migrations VALUES('20261214_002','fixture');
        CREATE TABLE pages(id uuid,fb_page_id text,access_token text,messaging_auto_tag_checked_at timestamptz,
            messaging_auto_tag_cursor text,messaging_auto_tag_scan_started_at timestamptz,owner uuid,unrelated text);
        INSERT INTO pages(id,fb_page_id,access_token,unrelated) VALUES('${page}','fb','token','omit');
        CREATE FUNCTION public.claim_messaging_auto_tag_page(uuid,uuid) RETURNS SETOF pages
            LANGUAGE sql SECURITY DEFINER AS $$ UPDATE pages SET owner=$1 WHERE id=$2 AND owner IS NULL RETURNING * $$;
        CREATE FUNCTION public.messaging_scan_checkpoint(uuid,uuid,text,jsonb) RETURNS jsonb
            LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN
                IF $3<>'load' OR NOT EXISTS(SELECT FROM pages WHERE id=$1 AND owner=$2 AND messaging_auto_tag_cursor IS NULL)
                    THEN RAISE EXCEPTION 'checkpoint rejected'; END IF;
                RETURN '{"batch":null,"conversations":[]}'; END $$;
        CREATE FUNCTION public.record_tokko_inquiry_events(uuid,uuid,jsonb,boolean) RETURNS void
            LANGUAGE plpgsql AS $$ BEGIN IF $2 IS NULL THEN RAISE EXCEPTION 'missing contact'; END IF; END $$;`);
    await db.exec(sql('migration_batch_saved_inquiries'));
    const upgrade = sql('migration_reduce_gateway_requests');
    // Production fingerprints refer to the installed claim and checkpoint.
    // Substitute only the two disposable fixtures for this local test.
    const fingerprints = await db.query(`SELECT proname,md5(replace(prosrc,chr(13),'')) digest
        FROM pg_proc WHERE proname IN ('claim_messaging_auto_tag_page','messaging_scan_checkpoint')`);
    const digests = Object.fromEntries(fingerprints.rows.map(row => [row.proname,row.digest]));
    await db.exec(upgrade.replace('d3aef7128210da3278fd1512c53a03c3',digests.claim_messaging_auto_tag_page)
        .replace('070358fea1f5481201ee29bc8ccd116c',digests.messaging_scan_checkpoint));
    for (const name of ['tokko_claim_messaging_scan(uuid,uuid)','tokko_import_inquiry_groups(uuid,jsonb)']) {
        for (const role of ['anon','authenticated','service_role']) {
            const result = await db.query("SELECT has_function_privilege($1,$2,'execute') ok",[role,name]);
            assert.equal(result.rows[0].ok, role==='service_role');
        }
    }
    const groups = Array.from({length:40},(_,i)=>({contact:i===10||i===39 ? null : owner, events:[]}));
    const batch = async value => (await db.query('SELECT public.tokko_import_inquiry_groups($1,$2) result',
        [page,JSON.stringify(value)])).rows[0].result;
    const claim = async () => (await db.query('SELECT public.tokko_claim_messaging_scan($1,$2) result',[owner,page])).rows[0].result;
    await db.exec("UPDATE pages SET messaging_auto_tag_cursor='reject'; SET ROLE service_role");
    await assert.rejects(claim,/checkpoint rejected/);
    await db.exec('RESET ROLE');
    assert.equal((await db.query('SELECT owner FROM pages')).rows[0].owner,null);
    await db.exec('UPDATE pages SET messaging_auto_tag_cursor=NULL; SET ROLE service_role');
    const claimed = await claim();
    assert.equal(claimed.id,page);
    assert.deepEqual(claimed.checkpoint,{batch:null,conversations:[]});
    assert.equal('unrelated' in claimed,false);
    assert.equal(await claim(),null);
    assert.deepEqual(await batch(groups),groups.map(item=>item.contact!==null));
    await assert.rejects(()=>batch([...groups,groups[0]]));
    await assert.rejects(()=>batch([]));
    console.log('Gateway batching passed: grants, rollback, lease ownership, checkpoint load, receipts and bounds.');
} finally { await db.close(); }
