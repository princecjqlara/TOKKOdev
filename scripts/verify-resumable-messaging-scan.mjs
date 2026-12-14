// Called from the disposable SQL suite, with real inquiry functions installed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { verifyInquiryCounters } from './verify-inquiry-counters.mjs';
export async function verifyResumableMessagingScan(db, page, owner, contact) {
 let checks = 0;
 const eq = (a,b) => { assert.deepEqual(a,b); checks++; };
 const scalar = async sql => (await db.query(sql)).rows[0].value;
 await db.exec(`ALTER TABLE pages ADD COLUMN messaging_auto_tag_owner uuid,
 ADD COLUMN messaging_auto_tag_lease_until timestamptz, ADD COLUMN messaging_auto_tag_checked_at timestamptz DEFAULT now(),
 ADD COLUMN messaging_auto_tag_scan_started_at timestamptz DEFAULT now(), ADD COLUMN messaging_auto_tag_cursor text,
 ADD COLUMN messaging_auto_tag_attempted_at timestamptz, ADD COLUMN messaging_auto_tag_last_error text;
 CREATE TABLE tags(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),owner_type text,owner_id uuid,is_default boolean,name text);
 CREATE TABLE contact_tags(contact_id uuid REFERENCES contacts,tag_id uuid REFERENCES tags,PRIMARY KEY(contact_id,tag_id));
 INSERT INTO tags(owner_type,owner_id,is_default,name) VALUES('page','${page}',true,'Converted');
 UPDATE pages SET messaging_auto_tag_owner='${owner}',messaging_auto_tag_lease_until=now()+interval '1 minute' WHERE id='${page}';
 UPDATE tokko_insight_settings SET started_at=now()-interval '1 day',invalid_events=0,historical_events_ignored=0 WHERE page_id='${page}';`);
 await db.exec(fs.readFileSync('database/migration_resumable_messaging_scan.sql','utf8'));
 const compactKeys = fs.readFileSync('database/migration_compact_inquiry_keys.sql','utf8');
 const episodes = () => db.query('SELECT * FROM tokko_inquiry_episode_facts ORDER BY episode_id');
 const originalEpisodes = (await episodes()).rows;
 const keys = (await db.query('SELECT id,event_key FROM tokko_inquiry_events ORDER BY id')).rows;
 assert.ok(keys.length > 0);
 await db.exec('BEGIN; SAVEPOINT prior_keys');
 await db.query("UPDATE tokko_inquiry_events SET event_key='legacy-key' WHERE id=$1",[keys[0].id]);
 const migrationBody = compactKeys.slice(compactKeys.indexOf('SET LOCAL'),compactKeys.lastIndexOf('COMMIT;'));
 await assert.rejects(() => db.exec(migrationBody),/cannot be reconstructed/);
 await db.exec('ROLLBACK TO prior_keys; COMMIT');
 await db.exec(compactKeys);
 await db.exec(compactKeys);
 eq((await episodes()).rows,originalEpisodes);
 eq((await db.query('SELECT id,e.event_key FROM tokko_inquiry_events e ORDER BY id')).rows,keys);
 eq(await scalar("SELECT has_function_privilege('anon','event_key(tokko_inquiry_events)','EXECUTE') value"),false);
 const replay = [{message_id:'compact-key-replay',kind:'inbound',source:'messenger',occurred_at:new Date().toISOString()}];
 for (let attempt=0; attempt<2; attempt++) {
  const result = await db.query('SELECT public.record_tokko_inquiry_events($1,$2,$3,false) value',[page,contact,JSON.stringify(replay)]);
  eq(result.rows[0].value.accepted,1);
 }
 eq(await scalar("SELECT count(*)::int value FROM tokko_inquiry_events e WHERE e.event_key='message:compact-key-replay'"),1);
 const call = async (action,payload={},claim=owner) => (await db.query('SELECT messaging_scan_checkpoint($1,$2,$3,$4) value',
  [page,claim,action,JSON.stringify(payload)])).rows[0].value;
 await db.exec(fs.readFileSync('database/migration_skip_expired_orphan_imports.sql','utf8'));
 await db.exec('BEGIN');
 await db.query("UPDATE tokko_insight_settings SET started_at=now()-interval '30 days' WHERE page_id=$1",[page]);
 const isolated = (await db.query("INSERT INTO contacts(page_id,psid,last_inbound_at) VALUES($1,'old-history',now()) RETURNING id",[page])).rows[0].id;
 const daysAgo = days => new Date(Date.now()-days*86400000).toISOString();
 const historical = (message_id,kind,days) => ({message_id,kind,source:'messenger',collector:'saved_history',occurred_at:daysAgo(days)});
 const record = async events => (await db.query('SELECT record_tokko_inquiry_events($1,$2,$3,false) result',
  [page,isolated,JSON.stringify(events)])).rows[0].result;
 const countMessage = async mid => (await db.query('SELECT count(*)::int n FROM tokko_inquiry_events WHERE page_id=$1 AND message_id=$2',[page,mid])).rows[0].n;
 const orphan = historical('old-orphan','outbound',12);
 for(let i=0;i<2;i++) eq((await record([orphan])).accepted,0);
 eq(await countMessage(orphan.message_id),0);
 eq((await record([historical('recent-orphan','outbound',2)])).accepted,1);
 eq((await record([{...orphan,message_id:'webhook',collector:undefined}])).accepted,1);
 eq((await record([{...orphan,message_id:'manual',source:'manual'}])).accepted,1);
 eq((await record([{...orphan,message_id:'stage',kind:'stage',stage:'converted'}])).accepted,1);
 eq((await record([historical('later-inbound','inbound',10),orphan])).accepted,1);
 eq(await countMessage(orphan.message_id),0);
 // A newer echo can arrive before its older inbound in one batch or on two scan pages.
 await call('start',{since:daysAgo(20),next_cursor:null,conversations:[{id:'old-thread',psid:'old-history'}]});
 await call('history',{conversation_id:'old-thread',revision:0,events:[orphan],continuation:'older',done:false});
 eq(await countMessage(orphan.message_id),0);
 await call('history',{conversation_id:'old-thread',revision:1,events:[historical('earlier-inbound','inbound',13)],done:true});
 eq(await countMessage(orphan.message_id),1);
 const reverse = [historical('reverse-echo','outbound',15),historical('reverse-inbound','inbound',16)];
 eq((await record(reverse)).accepted,2);
 eq((await record(reverse)).accepted,2);
 eq(await countMessage('reverse-echo'),1);
 await db.exec('ROLLBACK');
 await db.exec('RESET enable_seqscan');
 // Match the observed 89-byte average provider identifier. Use outbound
 // fixtures so this does not change any episode or scan expectations.
 await db.query(`INSERT INTO tokko_inquiry_events(page_id,contact_id,message_id,kind,source,occurred_at,returning_after_days,time_basis)
   SELECT $1,$2,md5(i::text)||md5((i+1)::text)||left(md5((i+2)::text),24),
     'outbound','messenger',now()-i*interval '1 second',30,'provider' FROM generate_series(1,10000) i`,[page,contact]);
 await db.exec('VACUUM FULL tokko_inquiry_events');
 const size = table => scalar(`SELECT pg_total_relation_size('${table}')::int value`);
 const inquiryBefore = await size('tokko_inquiry_events');
 const beforeDigest = (await episodes()).rows;
 await db.exec(`ALTER TABLE outbound_message_events ADD COLUMN source_id uuid, ADD COLUMN source_name text,
   ADD COLUMN actor_name text, ADD COLUMN message_kind text, ADD COLUMN created_at timestamptz DEFAULT now();`);
 const compactHistory = fs.readFileSync('database/migration_compact_message_history.sql','utf8');
 await db.exec(compactHistory.replace(/COMMIT;\s*$/, 'ROLLBACK;'));
 eq(await scalar("SELECT to_regclass('app_private.campaign_message_blocks') IS NULL value"),true);
 eq(await scalar("SELECT count(*)::int value FROM tokko_inquiry_events WHERE message_id='compact-key-replay'"),1);
 await db.exec(compactHistory);
 const inquiryAfter = await size('tokko_inquiry_events');
 eq(inquiryAfter < inquiryBefore,true);
 eq((await episodes()).rows,beforeDigest);
 await db.query('SELECT record_tokko_inquiry_events($1,$2,$3,false)',[page,contact,JSON.stringify(replay)]);
 eq(await scalar("SELECT count(*)::int value FROM tokko_inquiry_events e WHERE e.event_key='sha256:'||encode(sha256(convert_to('compact-key-replay','UTF8')),'hex')"),1);
 for (const role of ['anon','authenticated']) {
  eq(await scalar(`SELECT has_function_privilege('${role}','tokko_export_attribution(uuid,text[])','EXECUTE') value`),false);
  eq(await scalar(`SELECT has_function_privilege('${role}','app_private.pack_campaign_messages(integer)','EXECUTE') value`),false);
 }
 await assert.rejects(()=>db.query("SELECT * FROM tokko_export_attribution($1,array_fill('test'::text,ARRAY[101]))",[page])); checks++;
 // A mix of large and small groups exercises partial blocks. The read-only
 // production sample averaged about twelve messages per projected block.
 await db.exec(`UPDATE outbound_message_events SET created_at=now()-interval '2 hours', source_name='Bulk',
     source_id=CASE WHEN substring(message_id FROM 11)::int<=5000 THEN '${owner}'::uuid
          ELSE md5((substring(message_id FROM 11)::int % 11)::text)::uuid END,
     message_kind='MESSAGE',contact_id='${contact}',
     message_id=CASE WHEN substring(message_id FROM 11)::int>100 THEN rpad(message_id,88,'x') ELSE message_id END
     WHERE message_id LIKE 'synthetic-%';
   INSERT INTO outbound_message_events(page_id,message_id,source_type,created_at)
     VALUES ('${page}','manual-stays','manual',now()-interval '2 days');`);
 await db.exec('VACUUM FULL outbound_message_events');
 const campaignBefore = await size('outbound_message_events');
 await db.exec('BEGIN');
 eq(await scalar('SELECT app_private.pack_campaign_messages(37) value'),37);
 await db.exec('ROLLBACK');
 eq(await scalar("SELECT count(*)::int value FROM outbound_message_events WHERE source_type='campaign' AND message_id LIKE 'synthetic-%'"),10000);
 eq(await scalar('SELECT app_private.pack_campaign_messages(10000) value'),10000);
 await db.exec('VACUUM FULL outbound_message_events');
 const campaignAfter = await size('outbound_message_events') + await size('app_private.campaign_message_blocks');
 eq(campaignAfter < campaignBefore,true);
 const blocks = await scalar('SELECT count(*)::int value FROM app_private.campaign_message_blocks');
 console.log(JSON.stringify({syntheticMessages:10000,blocks,inquiryBefore,inquiryAfter,campaignBefore,campaignAfter}));
 eq(await scalar("SELECT max(cardinality(message_keys)) value FROM app_private.campaign_message_blocks"),40);
 eq(await scalar("SELECT count(*)::int value FROM outbound_message_events WHERE message_id='manual-stays'"),1);
 await db.exec('SET ROLE service_role');
 eq(await scalar(`SELECT count(*)::int value FROM tokko_export_attribution('${page}',ARRAY(SELECT 'synthetic-'||i FROM generate_series(1,100) i)) WHERE source_name='Bulk'`),100);
 eq(await scalar(`SELECT count(*)::int value FROM tokko_export_attribution('10000000-0000-4000-8000-000000000002',ARRAY['synthetic-1'])`),0);
 await db.exec('RESET ROLE');
 for (const role of ['anon','authenticated']) {
  eq(await scalar(`SELECT has_function_privilege('${role}','messaging_scan_checkpoint(uuid,uuid,text,jsonb)','execute') value`),false);
 }
 eq((await call('load')).batch,null);
 await db.exec(`UPDATE pages SET messaging_auto_tag_lease_until=now()-interval '1 second' WHERE id='${page}'`);
 await assert.rejects(()=>call('load'));checks++;
 await db.exec(`UPDATE pages SET messaging_auto_tag_lease_until=now()+interval '1 minute' WHERE id='${page}'`);
 const since = new Date(Date.now()-7*86400_000).toISOString();
 await call('start',{since,next_cursor:'outer-next',conversations:[{id:'thread',psid:'person-0'},{id:'later',psid:'person-1'}]});
 await assert.rejects(()=>call('finish'));checks++;
 const events = [
  {message_id:'scan-valid',kind:'stage',stage:'converted',source:'messenger',time_basis:'provider',occurred_at:new Date(Date.now()-1000).toISOString()},
  {message_id:'scan-old',kind:'inbound',occurred_at:new Date(Date.now()-2*86400_000).toISOString()},
  {message_id:'scan-invalid',kind:'inbound',occurred_at:null}
 ];
 const payload = {conversation_id:'thread',revision:0,events,continuation:'opaque-next',done:false};
 await assert.rejects(()=>call('history',payload,'20000000-0000-4000-8000-000000000099'));checks++;
 eq(await scalar('SELECT count(*)::int value FROM app_private.messaging_scan_receipts'),0);
 // Failure after inquiry writes must roll back counters, tags, receipts AND checkpoint.
 await db.exec(`CREATE FUNCTION reject_scan_tag() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'injected';END;$$;
 CREATE TRIGGER fail_tag BEFORE INSERT ON contact_tags FOR EACH ROW EXECUTE FUNCTION reject_scan_tag();`);
 await assert.rejects(()=>call('history',payload));checks++;
 eq(await scalar('SELECT count(*)::int value FROM app_private.messaging_scan_receipts'),0);
 eq(await scalar(`SELECT invalid_events::int value FROM tokko_insight_settings WHERE page_id='${page}'`),0);
 await db.exec('DROP TRIGGER fail_tag ON contact_tags');
 await call('history',payload);
 await assert.rejects(()=>call('history',payload));checks++;
 eq(await scalar(`SELECT count(*)::int value FROM contact_tags WHERE contact_id='${contact}'`),1);
 eq(await scalar(`SELECT invalid_events::int value FROM tokko_insight_settings WHERE page_id='${page}'`),1);
 eq(await scalar(`SELECT historical_events_ignored::int value FROM tokko_insight_settings WHERE page_id='${page}'`),1);
 await call('reset',{conversation_id:'thread',revision:1});
 await call('history',{...payload,revision:2});
 eq(await scalar(`SELECT invalid_events::int value FROM tokko_insight_settings WHERE page_id='${page}'`),1);
 eq(await scalar(`SELECT historical_events_ignored::int value FROM tokko_insight_settings WHERE page_id='${page}'`),1);
 eq(await scalar('SELECT count(*)::int value FROM app_private.messaging_scan_receipts'),3);
 eq((await call('load')).conversations.find(c=>c.conversation_id==='thread').continuation,'opaque-next');
 await call('yield');
 await assert.rejects(()=>call('load'));checks++;
 await db.exec(`UPDATE pages SET messaging_auto_tag_owner='${owner}',messaging_auto_tag_lease_until=now()+interval '1 minute' WHERE id='${page}'`);
 eq(Date.parse((await call('load')).batch.since_at),Date.parse(since));
 await call('history',{conversation_id:'thread',revision:3,events:[],done:true});
 await assert.rejects(()=>call('finish'));checks++;
 const second=await scalar(`SELECT id value FROM contacts WHERE page_id='${page}' AND psid='person-1'`);
 const sent=new Date(Date.now()-2000).toISOString();
 await db.query(`INSERT INTO outbound_message_events(page_id,contact_id,message_id,source_type,sent_at) VALUES($1,$2,'newer-echo','campaign',$3)`,[page,second,sent]);
 eq(await scalar('SELECT app_private.pack_campaign_messages(100) value'),0);
 await db.exec("UPDATE outbound_message_events SET created_at=now()-interval '3 hours' WHERE message_id='newer-echo'");
 eq(await scalar('SELECT app_private.pack_campaign_messages(100) value'),1);
 eq(await scalar(`SELECT count(*)::int value FROM app_private.campaign_message('${page}','newer-echo','${contact}')`),0);
 eq(await scalar(`SELECT count(*)::int value FROM app_private.campaign_message('${page}','newer-echo','${second}')`),1);
 await call('history',{conversation_id:'later',revision:0,events:[{message_id:'newer-echo',kind:'outbound',occurred_at:sent}],continuation:'older',done:false});
 eq(await scalar("SELECT count(*)::int value FROM tokko_inquiry_events WHERE message_digest=sha256(convert_to('newer-echo','UTF8'))"),0);
 await call('history',{conversation_id:'later',revision:1,events:[{message_id:'older-inbound',kind:'inbound',occurred_at:new Date(Date.now()-4000).toISOString()}],done:true});
 eq(await scalar("SELECT source value FROM tokko_inquiry_events WHERE message_digest=sha256(convert_to('newer-echo','UTF8'))"),'campaign');
 eq((await call('finish')).more,true);
 eq(await scalar(`SELECT messaging_auto_tag_cursor value FROM pages WHERE id='${page}'`),'outer-next');
 eq(await scalar('SELECT count(*)::int value FROM app_private.messaging_scan_batches'),0);
 // The final batch closes at the original scan boundary, never at completion time.
 await db.exec(`UPDATE pages SET messaging_auto_tag_owner='${owner}',messaging_auto_tag_lease_until=now()+interval '1 minute' WHERE id='${page}'`);
 const boundary=await scalar(`SELECT messaging_auto_tag_scan_started_at::text value FROM pages WHERE id='${page}'`);
 await call('start',{since,next_cursor:null,conversations:[]});
 eq((await call('finish')).more,false);
 eq(await scalar(`SELECT messaging_auto_tag_checked_at::text value FROM pages WHERE id='${page}'`),boundary);
 // Match the installed retention body exactly. A modified baseline must
 // fail the version guard instead of replacing a newer cleanup function.
 await db.exec(`CREATE FUNCTION public.cleanup_outbound_message_events(retention interval DEFAULT '30 days',batch_size integer DEFAULT 20000)
 RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
    deleted_count INTEGER;
BEGIN
    IF retention < INTERVAL '7 days' THEN
        RAISE EXCEPTION 'retention must be at least 7 days';
    END IF;
    IF batch_size < 1000 OR batch_size > 100000 THEN
        RAISE EXCEPTION 'batch_size must be between 1000 and 100000';
    END IF;

    WITH doomed AS (
        SELECT id FROM public.outbound_message_events
        WHERE created_at < NOW() - retention
        LIMIT batch_size
    )
    DELETE FROM public.outbound_message_events
    WHERE id IN (SELECT id FROM doomed);

    GET DIAGNOSTICS deleted_count = ROW_COUNT;
    RETURN deleted_count;
END;
$$`);
 await db.exec(fs.readFileSync('database/migration_enable_campaign_packing.sql','utf8'));
 await assert.rejects(()=>db.query("SELECT cleanup_outbound_message_events('6 days',1000)")); checks++;
 await db.exec(`INSERT INTO outbound_message_events(page_id,message_id,source_type,source_name,created_at)
    VALUES ('${page}','synthetic-1','campaign','Updated',now()-interval '2 hours'),
           ('${page}','expires','manual','Expired',now()-interval '31 days'),
           ('${page}','fresh','campaign','Recent',now())`);
 const attribution = () => scalar(`SELECT source_name value FROM tokko_export_attribution('${page}',ARRAY['synthetic-1'])`);
 eq(await attribution(),'Updated');
 await db.exec("UPDATE app_private.campaign_message_blocks SET latest_created_at=now()-interval '31 days' WHERE message_keys @> ARRAY[app_private.message_key('newer-echo')]");
 eq(await scalar('SELECT cleanup_outbound_message_events() value'),2);
 eq(await scalar("SELECT count(*)::int value FROM outbound_message_events WHERE message_id='fresh'"),1);
 eq(await scalar("SELECT count(*)::int value FROM outbound_message_events WHERE message_id='synthetic-1'"),0);
 eq(await scalar('SELECT cleanup_outbound_message_events() value'),0);
 eq(await scalar(`SELECT count(*)::int value FROM tokko_export_attribution('${page}',ARRAY['newer-echo'])`),0);
 eq(await attribution(),'Updated');
 const growth = fs.readFileSync('database/migration_reduce_background_index_growth.sql','utf8');
 const report = async () => (await db.query(`SELECT e.episode_id, e.inbound_messages,
   min(v.occurred_at) FILTER (WHERE v.kind='outbound' AND v.source<>'campaign') AS first_reply
   FROM tokko_inquiry_episode_facts e LEFT JOIN tokko_inquiry_events v
   ON v.page_id=e.page_id AND v.contact_id=e.contact_id AND v.occurred_at>=e.started_at
    AND (e.next_episode_at IS NULL OR v.occurred_at<e.next_episode_at)
   GROUP BY e.episode_id,e.inbound_messages ORDER BY e.episode_id`)).rows;
 const priorReport = await report();
 const oldBytes = await size('tokko_inquiry_events_contact_time');
 await db.exec(growth.replace(/COMMIT;\s*$/, 'ROLLBACK;'));
 eq(await scalar("SELECT to_regclass('public.tokko_inquiry_events_contact_kind') IS NULL value"),true);
 eq(await size('tokko_inquiry_events_contact_time'),oldBytes);
 await db.exec(growth);
 eq(await report(),priorReport);
 eq(await size('tokko_inquiry_events_contact_kind') < oldBytes,true);
 eq(await scalar("SELECT count(*)::int value FROM pg_class WHERE relname IN ('contacts','tokko_inquiry_events') AND 'autovacuum_vacuum_threshold=500'=ANY(reloptions)"),2);
 await db.query('SELECT record_tokko_inquiry_events($1,$2,$3,false)',[page,contact,JSON.stringify(replay)]);
 eq(await report(),priorReport);
 await assert.rejects(()=>db.exec(growth),/Unexpected inquiry index|does not exist/);
 await db.exec('ROLLBACK');
 await verifyInquiryCounters(db,page,contact);
 const dense = fs.readFileSync('database/migration_denser_campaign_blocks.sql','utf8');
 const legacy = `SELECT count(*)::int value FROM tokko_export_attribution('${page}',
     ARRAY(SELECT 'synthetic-'||i FROM generate_series(1,100) i))`;
 await db.exec(dense.replace(/COMMIT;\s*$/, 'ROLLBACK;'));
 eq(await scalar(legacy),100);
 await db.exec(dense);
 eq(await scalar(legacy),100);
 eq(await attribution(),'Updated');
 await db.exec(`INSERT INTO outbound_message_events(page_id,contact_id,message_id,source_type,created_at)
   SELECT '${page}','${contact}','dense-'||i,'campaign',date_trunc('hour',now())-interval '3 hours'
   FROM generate_series(1,1000) i`);
 eq(await scalar('SELECT app_private.pack_campaign_messages(1000) value'),1000);
 const denseGroups = await scalar(`SELECT count(*)::int value FROM app_private.campaign_message_blocks
     WHERE latest_created_at=date_trunc('hour',now())-interval '3 hours'`);
 eq(denseGroups<50,true);
 eq(await scalar(`SELECT count(*)::int value FROM generate_series(1,1000) i
     CROSS JOIN LATERAL app_private.campaign_message('${page}','dense-'||i,'${contact}') b`),1000);
 eq(await scalar(`SELECT count(*)::int value FROM generate_series(1,1000) i
     CROSS JOIN LATERAL app_private.campaign_message('${page}','dense-'||i,'${second}') b`),0);
 eq(await scalar(`SELECT count(*)::int value FROM tokko_export_attribution('${page}',
     ARRAY(SELECT 'dense-'||i FROM generate_series(1,100) i))`),100);
 eq(await scalar(`SELECT count(*)::int value FROM tokko_export_attribution('10000000-0000-4000-8000-000000000002',
     ARRAY(SELECT 'dense-'||i FROM generate_series(1,100) i))`),0);
 eq(await scalar("SELECT max(cardinality(message_keys)) value FROM app_private.campaign_message_blocks"),40);
 eq(await scalar("SELECT count(*)::int value FROM outbound_message_events WHERE message_id='fresh'"),1);
 for (const role of ['anon','authenticated','service_role']) {
  eq(await scalar(`SELECT has_function_privilege('${role}','app_private.pack_campaign_messages(integer)','execute') value`),false);
  eq(await scalar(`SELECT has_function_privilege('${role}','app_private.campaign_message(uuid,text,uuid)','execute') value`),false);
 }
 console.log(JSON.stringify({denseMessages:1000,denseGroups}));
 return checks;
}
