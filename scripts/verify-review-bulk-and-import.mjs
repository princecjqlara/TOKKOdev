import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
const require = createRequire(resolve(process.env.TOKKO_TEST_TOOLS || 'outputs/campaign-scale-tools/package.json'));
const { PGlite } = require('@electric-sql/pglite');
const db = await PGlite.create();
const migration = readFileSync('database/migration_review_bulk_and_import.sql','utf8');
const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12,'0');
const page = id(10), other = id(11), user = id(12);
const query = async (text, args = []) => (await db.query(text,args)).rows;
try {
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
        CREATE SCHEMA app_private;
        CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
        INSERT INTO app_private.schema_migrations(version) VALUES('20261215_002');
        CREATE TABLE contacts(id uuid PRIMARY KEY,page_id uuid,psid text,name text,created_at timestamptz DEFAULT now(),
            last_interaction_at timestamptz,last_inbound_at timestamptz,first_interaction_at timestamptz);
        CREATE TABLE contact_tags(contact_id uuid,tag_id uuid);
        CREATE TABLE campaigns(id uuid PRIMARY KEY,page_id uuid,name text,message_text text,status text,total_recipients int,
            sent_count int,failed_count int,created_by uuid,audience_mode text,audience_materialized_at timestamptz,
            use_best_time boolean,is_loop boolean,loop_status text,use_ai_message boolean,template_name text,
            template_language text,recurrence text,created_at timestamptz,updated_at timestamptz);
        CREATE TABLE campaign_recipients(campaign_id uuid,contact_id uuid,status text);
        CREATE TABLE campaign_delivery_failures(campaign_id uuid,contact_id uuid,failed_at timestamptz,diagnostic jsonb);
        CREATE TABLE page_contact_imports(page_id uuid,processed_count int);
        CREATE FUNCTION finish_contact_import_slice(uuid,uuid,jsonb,text,text) RETURNS page_contact_imports
            LANGUAGE sql AS $$ SELECT $1,1 WHERE $2='${user}' $$;
        CREATE FUNCTION create_filtered_tracked_bulk_campaign(uuid,uuid,text,text,text,text,text,uuid[],uuid[],uuid[],date,date,text,integer,integer)
            RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$;
        INSERT INTO campaigns(id,page_id) VALUES('${id(20)}','${page}'),('${id(21)}','${other}');
        INSERT INTO contacts(id,page_id,psid,name)
            SELECT ('00000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'${page}',n::text,'Person '||n FROM generate_series(1,9)n;
        INSERT INTO contacts(id,page_id,psid,name) VALUES('${id(22)}','${other}','1','Other');
        INSERT INTO contact_tags SELECT id,'${id(30)}' FROM contacts WHERE psid<>'8';
        INSERT INTO contact_tags VALUES('${id(9)}','${id(31)}');
        UPDATE contacts SET last_inbound_at=now() WHERE psid='2';
        UPDATE contacts SET last_interaction_at=now() WHERE psid='3';
        INSERT INTO campaign_delivery_failures
            SELECT CASE WHEN psid='4' THEN '${id(21)}' ELSE '${id(20)}' END::uuid,id,
            now()-CASE WHEN psid='5' THEN interval '25 hours' ELSE interval '1 hour' END,
            jsonb_build_object('kind',CASE WHEN psid='6' THEN 'rate_limit' ELSE 'recipient_unavailable' END)
            FROM contacts;`);
    const digests = await query("SELECT proname,md5(prosrc) digest FROM pg_proc WHERE proname IN ('finish_contact_import_slice','create_filtered_tracked_bulk_campaign')");
    const hash = name => digests.find(r => r.proname===name).digest;
    const sql = migration.replace('dd0b076be6506073f0f0ea127a438fd8',hash('create_filtered_tracked_bulk_campaign'))
        .replace('64b41345aad8d13ca19173dee619db84',hash('finish_contact_import_slice'));
    await db.exec(sql.replace(/COMMIT;\s*$/, 'ROLLBACK;'));
    assert.equal((await query("SELECT FROM pg_proc WHERE proname='tokko_review_bulk_campaign'")).length,0);
    await db.exec(sql);
    await assert.rejects(db.exec(sql),/baseline/);
    await db.exec('ROLLBACK');
    for (const role of ['anon','authenticated','service_role']) {
        const permissions = await query("SELECT has_function_privilege($1,oid,'EXECUTE') allowed FROM pg_proc WHERE proname IN ('tokko_review_bulk_campaign','tokko_finish_import_with_contacts')",[role]);
        assert.equal(permissions.length,2);
        for (const p of permissions) assert.equal(p.allowed,role==='service_role');
    }
    await db.exec('SET ROLE service_role');
    const review = async (count, search=null, limit=null) => (await query(`SELECT public.tokko_review_bulk_campaign(
        $1,$2,'Test','Body',null,null,$3,ARRAY['${id(30)}']::uuid[],ARRAY['${id(31)}']::uuid[],
        ARRAY['${id(7)}']::uuid[],null,null,'include',0,$4,$5) result`,[page,user,search,limit,count]))[0].result;
    assert.deepEqual(await review(null),{unavailable_count:1});
    assert.deepEqual(await review(2),{unavailable_count:1});
    await assert.rejects(review(1,'Person 1'), /No sendable/);
    await assert.rejects(review(null,null,5), /unsliced/);
    await db.exec('RESET ROLE');
    assert.equal((await query('SELECT id FROM campaigns')).length,2);
    const result = await review(1);
    assert.equal(result.recipient_count,5);
    assert.deepEqual((await query('SELECT contact_id FROM campaign_recipients ORDER BY contact_id')).map(r=>r.contact_id),[2,3,4,5,6].map(id));
    assert.equal((await review(null,'Person 5')).recipient_count,1);
    const finish = async owner => (await query("SELECT tokko_finish_import_with_contacts($1,$2,'[]',null,null,ARRAY['1']) AS result",[page,owner]))[0].result;
    assert.deepEqual((await finish(user)).history_contacts,[{id:id(1),psid:'1',last_inbound_at:null}]);
    await assert.rejects(finish(other),/Missing import checkpoint/);
    console.log('Passed rollback, replay, permissions, Page isolation, exclusions, review counts, eligibility, empty audience and leased checkpoint tests.');
} finally { await db.close(); }
