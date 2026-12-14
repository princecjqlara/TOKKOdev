import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Uses the real collector, settings, write-count triggers, and two Pages
// installed by verify-performance-upgrade in disposable PostgreSQL.
export async function verifyInquiryCounters(db, page, contact) {
    const read = name => readFileSync('database/migration_' + name + '.sql', 'utf8');
    const gateway = read('reduce_gateway_requests');
    await db.exec(gateway.slice(gateway.indexOf('CREATE FUNCTION public.tokko_import_inquiry_groups'),
        gateway.indexOf('-- Return only the fields')) + `
        REVOKE ALL ON FUNCTION tokko_import_inquiry_groups(uuid,jsonb) FROM PUBLIC,anon,authenticated;
        GRANT EXECUTE ON FUNCTION tokko_import_inquiry_groups(uuid,jsonb) TO service_role;
        INSERT INTO app_private.schema_migrations VALUES('20261214_003','batch fixture');`);
    const sql = read('batch_inquiry_counters');
    const scalar = async (query, args=[]) => (await db.query(query,args)).rows[0].value;
    const writes = () => scalar("SELECT total value FROM writes WHERE kind='settings'");
    const sample = {message_id:'counter-test',kind:'inbound',collector:'saved_history',
        occurred_at:new Date(Date.now()-5000).toISOString()};
    const history = {...sample,occurred_at:'2000-01-01T00:00:00Z'};
    const groups = Array.from({length:40},()=>({contact,events:[history,history,{}]}));
    const save = batch => scalar('SELECT tokko_import_inquiry_groups($1,$2) value',[page,JSON.stringify(batch)]);
    const reset = () => db.exec(`UPDATE tokko_insight_settings SET invalid_events=0,historical_events_ignored=0;
        UPDATE writes SET total=0`);
    await db.exec(sql.replace(/COMMIT;\s*$/, 'ROLLBACK;'));
    await reset();
    assert.deepEqual(await save(groups),groups.map(()=>true));
    assert.equal(await writes(),40);
    await db.exec(sql);
    await reset();
    const other = await scalar(`INSERT INTO contacts(page_id,psid)
        VALUES('10000000-0000-4000-8000-000000000002','foreign-contact') RETURNING id value`);
    groups[4]={contact:other,events:[sample]};
    groups[19]={contact:'invalid',events:[sample]};
    groups[35]={contact,events:[sample]};
    groups[39]={contact,events:[sample]};
    await db.exec('SET ROLE service_role');
    assert.deepEqual(await save(groups),groups.map((_,i)=>i!==4 && i!==19));
    await db.exec('RESET ROLE');
    assert.equal(await writes(),1);
    assert.deepEqual((await db.query(`SELECT invalid_events::int invalid,historical_events_ignored::int historical,
        last_event_at=(SELECT max(occurred_at) FROM tokko_inquiry_events WHERE page_id=$1) fresh
        FROM tokko_insight_settings WHERE page_id=$1`,[page])).rows,[{invalid:36,historical:72,fresh:true}]);
    const replay = await scalar('SELECT record_tokko_inquiry_events($1,$2,$3,false) value',
        [page,contact,JSON.stringify([sample])]);
    assert.deepEqual(replay,{accepted:1,invalid:0,historical_ignored:0});
    assert.equal(await writes(),1);
    await assert.rejects(save([...groups,groups[0]]),/one to forty/);
    await assert.rejects(scalar('SELECT record_saved_inquiry_batch($1,$2) value',
        [page,JSON.stringify(groups)]),/one to ten/);
    for (const role of ['anon','authenticated','service_role']) {
        assert.equal(await scalar("SELECT has_function_privilege($1,'tokko_import_inquiry_groups(uuid,jsonb)','execute') value",[role]),role==='service_role');
        for (const helper of ['events(uuid,uuid,jsonb,boolean)','totals(uuid,integer,integer,integer,integer)']) {
            assert.equal(await scalar("SELECT has_function_privilege($1,$2,'execute') value",
                [role,'app_private.tokko_collect_inquiry_'+helper]),false);
        }
    }
    console.log('Inquiry counters passed. 40 summary writes reduced to one with ordered receipts and exact totals.');
}
