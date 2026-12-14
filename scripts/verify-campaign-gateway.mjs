// Run with the disposable PGlite dependency used by verify-gateway-batching.mjs.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
const require = createRequire(resolve(process.env.TOKKO_TEST_TOOLS || 'outputs/campaign-scale-tools/package.json'));
const { PGlite } = require('@electric-sql/pglite');
const db = await PGlite.create();
const a = '00000000-0000-4000-b000-000000000001';
const b = '00000000-0000-4000-b000-000000000002';
const result = async sql => (await db.query(sql)).rows[0].value;
try {
    await db.exec(`
        CREATE SCHEMA app_private;
        CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
        CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY, description text);
        INSERT INTO app_private.schema_migrations VALUES ('20261214_009','fixture');
        CREATE TABLE campaigns(id uuid PRIMARY KEY, page_id uuid, status text, message_text text,
            template_name text, template_language text, template_media_header jsonb, template_media_headers jsonb,
            started_at timestamptz, scheduled_at timestamptz, last_error text, use_ai_message boolean,
            background_delivery_enabled boolean DEFAULT true, use_best_time boolean, recurrence text, is_loop boolean DEFAULT false);
        CREATE TABLE campaign_recipients(campaign_id uuid,contact_id uuid,status text);
        INSERT INTO campaigns(id,page_id,status,message_text) VALUES
            ('${a}','${a}','sending','same'), ('${b}','${a}','draft','same');
        INSERT INTO campaign_recipients VALUES ('${a}','${a}','processing'), ('${b}','${a}','pending');
        CREATE FUNCTION public.claim_campaign_recipients(uuid,integer,timestamptz,boolean,interval DEFAULT interval '10 minutes')
        RETURNS TABLE(contact_id uuid,claim_token uuid) LANGUAGE sql AS $$
            SELECT contact_id, $1 FROM public.campaign_recipients WHERE campaign_id=$1 LIMIT $2
        $$;
        CREATE FUNCTION public.finish_campaign_recipient_batch(uuid,uuid,jsonb) RETURNS integer LANGUAGE sql
        AS $$ SELECT jsonb_array_length($3) $$;
        GRANT SELECT,UPDATE ON campaigns,campaign_recipients TO service_role;
    `);
    // The compatibility guard is checked separately on the real function definitions.
    const sql = readFileSync(new URL('../database/migration_campaign_gateway_checks.sql',import.meta.url),'utf8');
    await db.exec(sql.replace(/DO \$guard\$[\s\S]+?\$guard\$;/, ''));
    for (const signature of ['tokko_claim_campaign_slice(uuid,integer,timestamptz,boolean)',
        'tokko_save_campaign_checkpoint(uuid,uuid,jsonb)']) {
        for (const role of ['anon','authenticated','service_role']) {
            assert.equal(await result(`SELECT has_function_privilege('${role}','${signature}','execute') value`),role==='service_role');
        }
    }
    await db.exec('SET ROLE service_role');
    const claim = id => result(`SELECT tokko_claim_campaign_slice('${id}',1,NULL,false) value`);
    const activate = () => db.exec(`UPDATE campaigns SET status='sending' WHERE id='${b}'`);
    assert.deepEqual(await claim(b), {status:'draft',batch:[]});
    assert.deepEqual(await claim(a), {status:'sending',batch:[{contact_id:a,claim_token:a}]});
    await assert.rejects(activate(), e=>e.code==='TK409');
    assert.deepEqual(await claim(b), {status:'draft',batch:[]});
    await db.exec(`UPDATE campaign_recipients SET contact_id='${b}' WHERE campaign_id='${b}'`);
    await activate();
    await db.exec(`UPDATE campaigns SET status='draft',last_error='Stopped manually.' WHERE id='${a}'`);
    assert.deepEqual(await result(`SELECT tokko_save_campaign_checkpoint('${a}','${a}','[{}]') value`),
        {completed:1,status:'draft'});
    assert.deepEqual(await claim(a), {status:'draft',batch:[]});
    await db.exec(`UPDATE campaigns SET status='cancelled' WHERE id='${b}'`);
    assert.deepEqual(await claim(b), {status:'cancelled',batch:[]});
    console.log('Passed grants, combined status checks, duplicate rejection, disjoint audiences, Stop and cancellation.');
} finally { await db.close(); }
