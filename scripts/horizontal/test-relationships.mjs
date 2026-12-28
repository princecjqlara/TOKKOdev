import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(resolve(process.env.TOKKO_TEST_TOOLS || 'outputs/campaign-scale-tools/package.json'));
const { PGlite } = require('@electric-sql/pglite');
const sql = readFileSync(new URL('../../database/horizontal/relationships.sql', import.meta.url), 'utf8');
const db = await PGlite.create();
const rows = async query => (await db.query(query)).rows;
try {
    await assert.rejects(db.exec(sql), /Install the horizontal public views first/);
    await db.exec(`
        CREATE ROLE service_role;
        CREATE ROLE anon;
        CREATE ROLE authenticated;
        ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated;
        CREATE SCHEMA local_owner;
        CREATE SCHEMA remote_owner;
        CREATE FUNCTION local_owner.key(n integer) RETURNS uuid LANGUAGE sql IMMUTABLE
            AS 'SELECT md5(n::text)::uuid';
        SET search_path = local_owner, pg_catalog;
        CREATE TABLE public.tags(id uuid PRIMARY KEY, owner_type text, owner_id uuid, page_id uuid, name text);
        CREATE TABLE public.campaigns(id uuid PRIMARY KEY, page_id uuid, name text);
        CREATE TABLE public.workflow_automations(id uuid PRIMARY KEY, page_id uuid, enabled boolean);
        CREATE TABLE contacts(id uuid PRIMARY KEY, page_id uuid, name text);
        CREATE TABLE contact_tags(contact_id uuid, tag_id uuid);
        CREATE TABLE campaign_recipients(campaign_id uuid, contact_id uuid, status text);
        CREATE TABLE campaign_delivery_failures(campaign_id uuid, contact_id uuid);
        CREATE TABLE workflow_automation_states(automation_id uuid, contact_id uuid);
    `);
    for (const relation of ['contacts', 'contact_tags', 'campaign_recipients',
        'campaign_delivery_failures', 'workflow_automation_states']) {
        await db.exec(`
            CREATE TABLE remote_owner.${relation} (LIKE local_owner.${relation} INCLUDING ALL);
            CREATE VIEW public.${relation} AS
                SELECT * FROM local_owner.${relation} UNION ALL SELECT * FROM remote_owner.${relation};
        `);
    }
    await db.exec(`
        INSERT INTO contacts VALUES(key(1),key(11),'local');
        INSERT INTO remote_owner.contacts VALUES(key(2),key(11),'remote'), (key(3),key(12),'other');
        INSERT INTO public.tags VALUES
            (key(21),'page',key(11),NULL,'page'), (key(22),'business',key(99),key(11),'business'),
            (key(23),'user',key(98),key(11),'user'), (key(24),'user',key(98),NULL,'unbound'),
            (key(25),'page',key(11),key(12),'wrong binding'), (key(26),'page',key(12),key(11),'wrong owner'),
            (key(27),'business',key(99),key(12),'wrong page');
        INSERT INTO contact_tags VALUES(key(1),key(21));
        INSERT INTO remote_owner.contact_tags SELECT key(2),key(n) FROM generate_series(21,27) n;
        INSERT INTO public.campaigns VALUES(key(31),key(11),'campaign');
        INSERT INTO campaign_recipients VALUES(key(31),key(1),'sent');
        INSERT INTO remote_owner.campaign_recipients VALUES(key(31),key(2),'pending'),(key(31),key(3),'pending');
        INSERT INTO remote_owner.campaign_delivery_failures VALUES(key(31),key(2)),(key(31),key(3));
        INSERT INTO public.workflow_automations VALUES(key(41),key(11),true);
        INSERT INTO remote_owner.workflow_automation_states VALUES(key(41),key(2)),(key(41),key(3));
        GRANT SELECT ON ALL TABLES IN SCHEMA public TO service_role;
        SET search_path = pg_catalog;
        BEGIN;
        ${sql}
        COMMIT;
    `);

    // Check the one-argument composite signatures, cardinality and role grants
    // on which PostgREST's computed relationship discovery depends.
    const signatures = await rows(`
        SELECT s.relname || '->' || p.proname || CASE WHEN p.prorows = 1 THEN '' ELSE '[]' END AS edge
        FROM pg_proc p JOIN pg_class s ON s.reltype = p.proargtypes[0]
        JOIN pg_class t ON t.reltype = p.prorettype AND t.relname = p.proname
        WHERE p.pronamespace = 'public'::regnamespace AND s.relnamespace = 'public'::regnamespace
        AND t.relnamespace = 'public'::regnamespace AND p.pronargs = 1 AND p.proretset
        AND p.provolatile = 's' AND NOT p.prosecdef
        AND has_function_privilege('service_role', p.oid, 'EXECUTE')
        AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
        AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')
    `);
    assert.deepEqual(signatures.map(r => r.edge).sort(), [
        'contacts->contact_tags[]', 'contact_tags->tags', 'campaigns->campaign_recipients[]',
        'campaign_recipients->campaigns', 'campaign_recipients->contacts',
        'campaign_delivery_failures->contacts', 'workflow_automation_states->workflow_automations',
        'workflow_automation_states->contacts'
    ].sort());

    await db.exec('SET ROLE service_role');
    await assert.rejects(db.query('SELECT * FROM remote_owner.contacts'), /permission denied/);
    // Inlining keeps the due-row limit and tag filters visible to the planner.
    for (const query of [
        `SELECT c.name FROM public.contacts c WHERE EXISTS (
            SELECT FROM public.contact_tags(c) l WHERE l.tag_id = '00000000-0000-0000-0000-000000000021')`,
        `SELECT p.name FROM public.campaigns p CROSS JOIN LATERAL (
            SELECT FROM public.campaign_recipients(p) r WHERE r.status = 'pending' LIMIT 1) due`
    ]) {
        const plan = await rows('EXPLAIN (FORMAT JSON) ' + query);
        assert.doesNotMatch(JSON.stringify(plan), /Function Scan/);
    }
    assert.deepEqual(await rows(`
        SELECT c.name, count(*)::int n FROM public.contacts c
        CROSS JOIN LATERAL public.contact_tags(c) l GROUP BY c.name ORDER BY 1
    `), [{name:'local', n:1}, {name:'remote', n:3}]);
    assert.deepEqual(await rows(`
        SELECT t.name FROM public.contact_tags l CROSS JOIN LATERAL public.tags(l) t ORDER BY 1
    `), ['business','page','page','user'].map(name => ({name})));
    assert.deepEqual(await rows(`
        SELECT c.name FROM public.contacts c
        WHERE EXISTS (SELECT FROM public.contact_tags(c) l JOIN public.tags t ON t.id=l.tag_id WHERE t.name='page')
        AND NOT EXISTS (SELECT FROM public.contact_tags(c) l JOIN public.tags t ON t.id=l.tag_id WHERE t.name='user')
    `), [{name:'local'}]);
    assert.deepEqual(await rows(`
        SELECT r.status FROM public.campaigns p CROSS JOIN LATERAL public.campaign_recipients(p) r ORDER BY 1
    `), [{status:'pending'}, {status:'sent'}]);
    assert.deepEqual(await rows(`
        SELECT p.name FROM public.campaign_recipients r CROSS JOIN LATERAL public.campaigns(r) p WHERE r.status='pending'
    `), [{name:'campaign'}]);
    for (const [source, expected] of [
        ['campaign_recipients', ['local','remote']],
        ['campaign_delivery_failures', ['remote']],
        ['workflow_automation_states', ['remote']]
    ]) {
        assert.deepEqual(await rows(`
            SELECT c.name FROM public.${source} r CROSS JOIN LATERAL public.contacts(r) c ORDER BY 1
        `), expected.map(name => ({name})));
    }
    assert.deepEqual(await rows(`
        SELECT a.enabled FROM public.workflow_automation_states s
        CROSS JOIN LATERAL public.workflow_automations(s) a WHERE a.enabled
    `), [{enabled:true}]);
    console.log('Eight service-only computed relationships passed on synthetic UNION views.');
} finally {
    await db.close();
}
