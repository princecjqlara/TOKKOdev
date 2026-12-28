// Offline PostgreSQL. Local relation stands in for the FDW table so faults
// can be injected without touching the live contact database or sender.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {readFileSync} from 'node:fs';
const require=createRequire(resolve('outputs/campaign-scale-tools/package.json'));
const {PGlite}=require('@electric-sql/pglite');
const db=await PGlite.create();
const sql=name=>readFileSync(new URL('../database/shards/'+name+'.sql',import.meta.url),'utf8');
const one=async query=>(await db.query(query)).rows[0].v;
const count=where=>one('SELECT count(*)::int v FROM public.contacts WHERE '+where);
const run=()=>one('SELECT tokko_operator.move_profiles(100) v');
const reset=()=>db.query('UPDATE tokko_operator.profile_control SET cursor_id=NULL,next_scan=now()');
try {
    await db.exec(`CREATE ROLE tokko_profile_link;CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;
        CREATE SCHEMA app_private; CREATE SCHEMA tokko_operator; CREATE SCHEMA tokko_store;
        CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
        INSERT INTO app_private.schema_migrations VALUES ('20261228_003','test');
        CREATE TABLE tokko_store.identity(node text,version int);
        INSERT INTO tokko_store.identity VALUES ('db2',1);
        CREATE TABLE tokko_store.schema_migrations(version text PRIMARY KEY);
        INSERT INTO tokko_store.schema_migrations VALUES ('20261228_003');
        CREATE TABLE app_private.shard_progress(mode text,indexing boolean);
        INSERT INTO app_private.shard_progress VALUES ('directory',true);
        CREATE TABLE app_private.shard_registry(node text,project text);
        INSERT INTO app_private.shard_registry VALUES ('db2','mock');
        CREATE TABLE tokko_operator.state(project text,failures int,last_ok timestamptz,store_bytes bigint);
        INSERT INTO tokko_operator.state VALUES ('mock',0,now(),10000000);
        CREATE TABLE public.contacts(id uuid PRIMARY KEY,page_id uuid NOT NULL,psid text NOT NULL,
            name text,profile_pic text,created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now(),
            first_interaction_at timestamptz,last_interaction_at timestamptz,last_inbound_at timestamptz,
            best_contact_hour integer,best_contact_hours jsonb,interaction_count int,best_contact_confidence text,
            tokko_inquiry_origin_mid text, UNIQUE(page_id,psid));
        INSERT INTO public.contacts(id,page_id,psid,name,profile_pic,best_contact_hour,best_contact_hours,
            interaction_count,best_contact_confidence)
        SELECT (prefix||lpad(n::text,31,'0'))::uuid,'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
            prefix||n::text,'Name','picture',7,'[{"hour":7},{"hour":9},{"hour":10}]',8,'high'
            FROM generate_series(1,100)n CROSS JOIN (VALUES ('1'),('9')) t(prefix);
        CREATE TABLE public.campaign_recipients(contact_id uuid PRIMARY KEY REFERENCES contacts ON DELETE CASCADE);
        INSERT INTO campaign_recipients SELECT id FROM contacts;
        CREATE TEMP TABLE original AS SELECT * FROM contacts;`);
    await db.exec(sql('profile_store'));
    await db.exec("INSERT INTO tokko_store.schema_migrations VALUES('20261228_005')");
    await db.exec(sql('profile_unique'));
    await db.exec('CREATE VIEW tokko_operator.remote_profiles AS SELECT * FROM tokko_store.contact_profiles; CREATE VIEW tokko_operator.remote_updates AS SELECT * FROM tokko_store.profile_updates;');
    await db.exec(sql('profile_owner'));
    await db.exec(sql('profile_stable'));
    assert.equal(await run(),0);
    await db.exec("UPDATE tokko_operator.profile_control SET mode='split',activated=true");
    assert.equal(await run(),0);
    await db.exec("UPDATE tokko_operator.profile_control SET readers_verified=true");
    await db.exec(`CREATE FUNCTION distort() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN NEW.body:=NEW.body||'{"name":"bad"}';RETURN NEW;END $$;
        CREATE TRIGGER distort BEFORE INSERT ON tokko_store.contact_profiles FOR EACH ROW EXECUTE FUNCTION distort();`);
    await assert.rejects(run(),/read-back/);
    assert.equal(await count('profile_version IS NULL'),200);
    await db.exec('DROP TRIGGER distort ON tokko_store.contact_profiles');
    assert.equal(await run(),100);
    assert.equal(await run(),0);
    assert.equal(await count('profile_version IS NOT NULL AND best_contact_hours IS NULL'),100);
    assert.equal(await count('profile_version IS NULL AND best_contact_hours IS NOT NULL'),100);
    assert.equal(await one(`SELECT count(*)::int v FROM original o JOIN contacts c USING(id)
        JOIN tokko_operator.remote_profiles r ON r.version=c.profile_version WHERE r.body=to_jsonb(o)`),100);
    assert.equal(await one(`SELECT jsonb_array_length(public.tokko_contact_profiles(
        'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',array_agg(id))) v FROM contacts WHERE profile_version IS NOT NULL`),100);
    assert.equal(await one(`SELECT jsonb_array_length(public.tokko_contact_profiles(
        'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',array_agg(id))) v FROM contacts WHERE profile_version IS NOT NULL`),0);
    await db.exec('CREATE TEMP TABLE pinned AS SELECT id,profile_version FROM contacts');
    for(let sync=0;sync<3;sync++) await db.exec(`INSERT INTO contacts(id,page_id,psid,name) SELECT gen_random_uuid(),page_id,psid,'Edited'
        FROM contacts WHERE psid='11' ON CONFLICT(page_id,psid) DO UPDATE SET name=excluded.name`);
    assert.equal(await count("psid='11' AND name='Edited' AND profile_pending AND profile_version IS NOT NULL"),1);
    await db.exec("UPDATE contacts SET best_contact_hours='[]',interaction_count=0 WHERE psid='11'");
    await db.exec("UPDATE contacts SET name='Edited twice' WHERE psid='11'");
    await db.exec("ALTER TABLE tokko_store.profile_updates DISABLE TRIGGER consume_updates");
    await assert.rejects(run(), /read-back/);
    assert.equal(await count('profile_pending'),1);
    await db.exec("ALTER TABLE tokko_store.profile_updates ENABLE TRIGGER consume_updates");
    assert.equal(await run(),0);
    assert.equal(await count('profile_pending'),0);
    assert.equal(await one("SELECT count(*)::int v FROM tokko_store.contact_profiles WHERE psid='11' AND body->>'name'='Edited twice' AND body->>'interaction_count'='0' AND body->'best_contact_hours'='[]' AND body->>'profile_pic'='picture'"),1);
    assert.equal(await one("SELECT count(*)::int v FROM pinned p JOIN contacts c USING(id) WHERE p.profile_version IS NOT DISTINCT FROM c.profile_version"),200);
    assert.equal(await one("SELECT count(*)::int v FROM tokko_store.contact_profiles"),100);
    assert.equal(await one("SELECT count(*)::int v FROM tokko_operator.profile_retired"),0);
    await assert.rejects(db.exec("INSERT INTO tokko_store.contact_profiles SELECT gen_random_uuid(),contact_id,page_id,psid,body,now() FROM tokko_store.contact_profiles LIMIT 1"),/unique/);
    await db.exec("UPDATE original SET best_contact_hours='[]',interaction_count=0 WHERE psid='11'");
    await db.exec("INSERT INTO contacts(id,page_id,psid) SELECT ('f'||lpad(i::text,31,'0'))::uuid,'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa','extra'||i FROM generate_series(1,10)i");
    await reset();
    assert.equal(await run(),5);
    assert.equal(await count('profile_version IS NOT NULL'),105);
    await db.exec("DELETE FROM contacts WHERE psid LIKE 'extra%'");
    assert.equal(await run(),5);
    assert.equal(await count('profile_version IS NOT NULL'),100);
    await reset();
    await db.exec("UPDATE tokko_operator.profile_control SET mode='restore',cursor_id=NULL");
    assert.equal(await run(),100);
    assert.equal(await count('profile_version IS NULL'),200);
    assert.equal(await one(`SELECT count(*)::int v FROM contacts c JOIN original o USING(id)
        WHERE to_jsonb(c)-'profile_version'-'profile_pending'-'name'=to_jsonb(o)-'name'`),200);
    assert.equal(await one('SELECT count(DISTINCT (page_id,psid))::int v FROM contacts'),200);
    assert.equal(await one('SELECT count(*)::int v FROM campaign_recipients'),200);
    console.log('PASS: split, verification failure rollback, exact profiles, duplicate upsert, scoped reads, retry, restore and queue preservation');
} finally { await db.close(); }
