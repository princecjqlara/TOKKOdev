// Called from the disposable SQL suite, with real inquiry functions installed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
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
 await call('history',{conversation_id:'later',revision:0,events:[{message_id:'newer-echo',kind:'outbound',occurred_at:sent}],continuation:'older',done:false});
 eq(await scalar("SELECT count(*)::int value FROM tokko_inquiry_events WHERE message_id='newer-echo'"),0);
 await call('history',{conversation_id:'later',revision:1,events:[{message_id:'older-inbound',kind:'inbound',occurred_at:new Date(Date.now()-4000).toISOString()}],done:true});
 eq(await scalar("SELECT source value FROM tokko_inquiry_events WHERE message_id='newer-echo'"),'campaign');
 eq((await call('finish')).more,true);
 eq(await scalar(`SELECT messaging_auto_tag_cursor value FROM pages WHERE id='${page}'`),'outer-next');
 eq(await scalar('SELECT count(*)::int value FROM app_private.messaging_scan_batches'),0);
 // The final batch closes at the original scan boundary, never at completion time.
 await db.exec(`UPDATE pages SET messaging_auto_tag_owner='${owner}',messaging_auto_tag_lease_until=now()+interval '1 minute' WHERE id='${page}'`);
 const boundary=await scalar(`SELECT messaging_auto_tag_scan_started_at::text value FROM pages WHERE id='${page}'`);
 await call('start',{since,next_cursor:null,conversations:[]});
 eq((await call('finish')).more,false);
 eq(await scalar(`SELECT messaging_auto_tag_checked_at::text value FROM pages WHERE id='${page}'`),boundary);
 return checks;
}
