// Run from the maintained root with --env-file=.env.local. Default is audit only.
// Installation is additive. Never touch the legacy tables or worker schedules.
import fs from 'node:fs';
import pg from 'pg';
import {randomBytes} from 'node:crypto';
import {validateUsageAuditTarget} from '../audit-database-usage.mjs';

const primaryRef='ucirfbweulbvjxmvtiox',peerRef='loqtapnuzakkpadpdpqn';
const sql=name=>fs.readFileSync(new URL('../../database/horizontal/'+name+'.sql',import.meta.url),'utf8');
const [init,views]=sql('routing').split('-- AFTER LINK');
const [peerDDL,mainDDL]=sql('link').split('-- COORDINATOR ONLY');
const [mainDown,peerDown]=sql('routing-down').split('-- DB2 ONLY');
const split=mainDDL.indexOf('IMPORT FOREIGN SCHEMA');
const verifyAt=mainDDL.indexOf('DO $verify$');
const initMain=sql('bootstrap')+sql('coordinator')+init+mainDDL.slice(0,split);
const installViews=mainDDL.slice(split,verifyAt)+views;
const initPeer=peerDDL+`
    REVOKE INSERT ON horizontal.write_batch,horizontal.recipient_batch,horizontal.claim_batch,
        horizontal.write_insight,horizontal.mutate FROM tokko_horizontal_link;
    ALTER ROLE tokko_horizontal_link SET default_transaction_read_only=on;
    CREATE TABLE horizontal.routing_migrations(version text PRIMARY KEY,installed_at timestamptz NOT NULL DEFAULT now());
    REVOKE ALL ON horizontal.routing_migrations FROM PUBLIC,anon,authenticated,service_role,tokko_horizontal_link;
    INSERT INTO horizontal.routing_migrations(version) VALUES('20261229_001');`;
const clients=[];
let phase='options',main,peer,undoPeer=false,mainCommitStarted=false;
const ensure=ok=>{if(!ok)throw Error('Precondition');};
const rows=async(db,query,args=[]) => (await db.query(query,args)).rows;
const one=async(db,query,args=[])=>{const data=await rows(db,query,args);ensure(data.length===1);return data[0]};
async function connect(project,connectionString){
    const url=new URL(connectionString);
    ensure(url.protocol==='postgresql:'&&!url.hash&&!url.search&&url.username==='postgres.'+project&&
        url.port==='5432'&&url.pathname==='/postgres'&&url.hostname.endsWith('.pooler.supabase.com'));
    const ca=fs.readFileSync('.vercel/tokko-shard-prod-ca-2021.crt','utf8');
    const db=new pg.Client({connectionString,ssl:{ca,rejectUnauthorized:true},connectionTimeoutMillis:20000,query_timeout:100000});
    db.on('error',()=>{});
    clients.push(db);
    await db.connect();
    return db;
}
const begin=async(db,secret)=>{
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ; SET LOCAL lock_timeout='750ms'; SET LOCAL statement_timeout='80s'; SET LOCAL idle_in_transaction_session_timeout='120s'");
    if(secret)await db.query("SELECT set_config('tokko.horizontal_link_secret',$1,true)",[secret]);
};
async function baseline(){
    phase='project and migration ledgers';
    const a=await one(main,`SELECT (SELECT max(version) FROM app_private.schema_migrations) ledger,
        to_regnamespace('horizontal') IS NOT NULL AS router,
        to_regnamespace('horizontal_peer') IS NOT NULL AS peer,
        EXISTS(SELECT FROM pg_foreign_server WHERE srvname='tokko_horizontal_store') linked,
        (SELECT relkind FROM pg_class WHERE oid='public.campaign_recipients'::regclass) queue,
        (SELECT relkind FROM pg_class WHERE oid='public.contacts'::regclass) contacts
        FROM app_private.shard_registry WHERE node='db2' AND project=$1`,[peerRef]);
    const b=await one(peer,`SELECT (SELECT max(version) FROM tokko_store.schema_migrations) ledger,
        (SELECT max(version) FROM horizontal.schema_migrations) owner,
        to_regclass('horizontal.routing_migrations') IS NOT NULL AS router,
        EXISTS(SELECT FROM pg_roles WHERE rolname='tokko_horizontal_link') linked,
        (SELECT count(*)::int FROM horizontal.buckets) assignments,
        (SELECT count(*)::int FROM horizontal.contacts) contacts,
        (SELECT count(*)::int FROM horizontal.campaign_recipients) queue,
        EXISTS(SELECT FROM horizontal.campaign_gates) OR EXISTS(SELECT FROM horizontal.queue_leases) busy
        FROM tokko_store.identity WHERE node='db2' AND version=1 AND project=$1`,[peerRef]);
    ensure(a.ledger==='20261228_005'&&a.contacts==='r'&&a.queue==='r'&&b.ledger==='20261228_006'&&
        b.owner==='20261229_002'&&!b.assignments&&!b.contacts&&!b.queue&&!b.busy);
    const flags=[a.router,a.peer,a.linked,b.router,b.linked];
    ensure(flags.every(Boolean)||flags.every(x=>!x));
    return {a,b,installed:flags.every(Boolean)};
}
async function catalog(){
    const grants=await rows(peer,`SELECT 'relation' kind,relname item,relacl::text acl,
        CASE WHEN relkind='v' THEN pg_get_viewdef(oid) END body FROM pg_class WHERE relnamespace='horizontal'::regnamespace
        UNION ALL SELECT 'schema',nspname,nspacl::text,NULL FROM pg_namespace WHERE nspname='horizontal'
        UNION ALL SELECT 'database',datname,datacl::text,NULL FROM pg_database WHERE datname=current_database()
        UNION ALL SELECT 'function',oid::regprocedure::text,proacl::text,pg_get_functiondef(oid) FROM pg_proc
            WHERE pronamespace='horizontal'::regnamespace ORDER BY 1,2`);
    const source=await rows(main,`SELECT oid::regprocedure::text name,proacl::text acl,pg_get_functiondef(oid) body FROM pg_proc
        WHERE pronamespace='public'::regnamespace AND proname IN ('claim_campaign_recipients','finish_campaign_recipient_batch',
          'pause_campaign_delivery','finish_contact_import_slice') ORDER BY 1`);
    return {grants,source};
}
const commands=['claim_batch','mutate','recipient_batch','write_batch','write_insight'];
async function validateRole(writable=false){
    phase='verify DB2 privileges';
    const g=await one(peer,`SELECT rolcanlogin AND NOT rolsuper AND NOT rolcreaterole AND NOT rolcreatedb
        AND NOT rolinherit AND NOT rolbypassrls AND rolconnlimit=8
        AND coalesce(rolconfig @> ARRAY['default_transaction_read_only=on'],false)=(NOT $1::boolean)
        AND NOT EXISTS(SELECT FROM pg_auth_members WHERE member=r.oid)
        AND NOT EXISTS(SELECT FROM pg_class c WHERE c.relnamespace='horizontal'::regnamespace
            AND (has_table_privilege(r.oid,c.oid,'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                OR has_table_privilege(r.oid,c.oid,'INSERT') IS DISTINCT FROM ($1 AND c.relname=ANY($2::text[]))
                OR (c.relkind<>'v' AND has_table_privilege(r.oid,c.oid,'SELECT'))))
        AND NOT EXISTS(SELECT FROM pg_proc p WHERE p.pronamespace='horizontal'::regnamespace
            AND has_function_privilege(r.oid,p.oid,'EXECUTE'))
        AND (SELECT count(*) FROM pg_class c WHERE c.relnamespace='horizontal'::regnamespace
            AND relkind='v' AND has_table_privilege(r.oid,c.oid,'SELECT'))=13
        AND (SELECT array_agg(version ORDER BY version) FROM horizontal.routing_migrations)=$3::text[]
        AS valid FROM pg_roles r WHERE rolname='tokko_horizontal_link'`,
        [writable,commands,writable?['20261229_001','20261229_002']:['20261229_001']]);
    ensure(g.valid);
}
async function verify(writable=false){
    await validateRole(writable);
    phase='verify foreign link and schema access';
    const policy=await one(main,`SELECT (SELECT array_agg(version ORDER BY version) FROM horizontal.routing_migrations)
        =$1::text[]
        AND NOT EXISTS(SELECT FROM unnest(ARRAY['anon','authenticated','service_role']) r
            WHERE has_schema_privilege(r,'horizontal','USAGE') OR has_schema_privilege(r,'horizontal_peer','USAGE')
            OR has_server_privilege(r,'tokko_horizontal_store','USAGE'))
        AND EXISTS(SELECT FROM pg_foreign_server s WHERE s.srvname='tokko_horizontal_store'
            AND s.srvoptions @> ARRAY['host=db.loqtapnuzakkpadpdpqn.supabase.co','port=5432','dbname=postgres',
            'sslmode=verify-full','sslrootcert=/etc/ssl/certs/postgres/ca.crt','updatable=false','truncatable=false'])
        AND (SELECT count(*) FROM pg_user_mappings WHERE srvname='tokko_horizontal_store')=1
        AND NOT EXISTS(SELECT FROM pg_foreign_table f JOIN pg_class c ON c.oid=f.ftrelid
            WHERE c.relnamespace='horizontal_peer'::regnamespace AND
            ((f.ftoptions @> ARRAY['updatable=true']) IS DISTINCT FROM ($2 AND c.relname=ANY($3::text[]))))
        AS valid`,[writable?['20261229_001','20261229_002','20261229_003']:['20261229_001','20261229_002'],writable,commands]);
    ensure(policy.valid);
    phase='compare foreign view columns';
    const layout=(schema,kind)=>`SELECT c.relname,a.attname,format_type(a.atttypid,a.atttypmod) kind,a.attnum
        FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid WHERE c.relnamespace='${schema}'::regnamespace
        AND c.relkind='${kind}' AND a.attnum>0 AND NOT a.attisdropped ORDER BY c.relname COLLATE "C",a.attnum`;
    const remote=await rows(peer,layout('horizontal','v'));
    const local=await rows(main,layout('horizontal_peer','f'));
    ensure(new Set(remote.map(x=>x.relname)).size===13&&JSON.stringify(local)===JSON.stringify(remote));
    phase='verify bucket assignments';
    const count=await one(main,`SELECT count(*)::int n FROM horizontal.owners o JOIN horizontal.buckets b USING(bucket,epoch)
        WHERE b.active AND o.state='ready' AND o.node='primary' AND o.epoch=1
        AND o.destination IS NULL AND o.digest IS NULL`);
    ensure(count.n===4096);
    const example=await one(main,"SELECT node FROM horizontal.resolve_owner('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa','router-check')");
    ensure(example.node==='primary');
    phase='verify live contact routes';
    const c=await one(main,`SELECT count(*)::int routed,count(DISTINCT id)::int ids,
        (SELECT count(*)::int FROM public.contacts) source,count(*) FILTER(WHERE node<>'primary')::int other
        FROM horizontal.contact_routes`);
    ensure(c.routed===c.source&&c.ids===c.source&&!c.other);
    phase='verify all recipients and Stops';
    const queue=await one(main,`WITH routed AS MATERIALIZED (SELECT * FROM horizontal.recipient_routes)
        SELECT count(*)::int recipients,count(DISTINCT (r.campaign_id,r.contact_id))::int memberships,
            count(DISTINCT r.campaign_id)::int campaigns,
            count(*) FILTER(WHERE c.last_error LIKE 'Stopped manually.%')::int manually_stopped,
            count(*) FILTER(WHERE r.claim_token IS NOT NULL OR r.claimed_at IS NOT NULL)::int held,
            count(*) FILTER(WHERE r.status='pending')::int pending,
            count(*) FILTER(WHERE (r.campaign_id,r.contact_id,r.status,r.claim_token,r.claimed_at,r.scheduled_at,r.next_scheduled_at)
                IS DISTINCT FROM (s.campaign_id,s.contact_id,s.status,s.claim_token,s.claimed_at,s.scheduled_at,s.next_scheduled_at)
                OR r.node IS DISTINCT FROM 'primary')::int differences
        FROM public.campaign_recipients s FULL JOIN routed r USING(campaign_id,contact_id)
        LEFT JOIN public.campaigns c ON c.id=r.campaign_id`);
    ensure(queue.differences===0&&queue.memberships===queue.recipients);
    return {buckets:count.n,contacts:c.routed,foreignViews:13,queue};
}
async function enableWrites(){
    const [db2Up,primaryUp]=sql('enable-writes').split('-- COORDINATOR ONLY');
    const [primaryDown,db2Down]=sql('disable-writes').split('-- DB2 ONLY');
    ensure(primaryUp&&db2Down);
    phase='capture read link settings';
    async function snapshot(){
        const role=await rows(peer,"SELECT rolconfig FROM pg_roles WHERE rolname='tokko_horizontal_link'");
        const link=await rows(main,`SELECT c.relname,f.ftoptions,c.relacl FROM pg_foreign_table f
            JOIN pg_class c ON c.oid=f.ftrelid WHERE c.relnamespace='horizontal_peer'::regnamespace ORDER BY c.relname`);
        return JSON.stringify({role,link,backup:await catalog()});
    }
    const before=await snapshot();
    const dir='.vercel/private-backups/horizontal-write-link-'+Date.now();
    fs.mkdirSync(dir,{mode:0o700});
    fs.writeFileSync(dir+'/baseline.json',before,{mode:0o600,flag:'wx'});
    fs.writeFileSync(dir+'/reverse.sql',sql('disable-writes'),{mode:0o600,flag:'wx'});
    ensure(fs.readFileSync(dir+'/baseline.json','utf8')===before);
    phase='DB2 write rehearsal';
    await begin(peer);
    await peer.query(db2Up);
    await validateRole(true);
    await peer.query(sql('probe-owner'));
    await peer.query('ROLLBACK');
    phase='DB2 write reversal';
    await begin(peer);
    await peer.query(db2Up);
    await peer.query(db2Down);
    await validateRole();
    await peer.query('ROLLBACK');
    phase='primary write reversal';
    await begin(main);
    await main.query(primaryUp);
    await main.query(primaryDown);
    await main.query('ROLLBACK');
    ensure(before===await snapshot());
    console.log({readLinkBackedUp:true,reversed:true,ownerProbeRolledBack:true});
    let peerCommitted=false,commitAttempt=false;
    try{
        phase='activate DB2 command grants';
        await begin(peer);
        await peer.query(db2Up);
        await validateRole(true);
        await peer.query('COMMIT');
        peerCommitted=true;
        phase='test remote command and rollback';
        await begin(main);
        await main.query(primaryUp);
        // Empty synthetic scope exercises the foreign INSERT/RETURNING and
        // transaction fence. This never dispatches or claims a real recipient.
        const {id}=await one(main,'SELECT gen_random_uuid() id');
        const probe=await one(main,`INSERT INTO horizontal_peer.claim_batch(campaign_id,page_id,generation,
            authorized_until,token,batch_size,include_unscheduled,stale_before)
            VALUES($1,gen_random_uuid(),1,clock_timestamp()+interval '60 seconds',gen_random_uuid(),
                1,true,clock_timestamp()-interval '10 minutes') RETURNING result`,[id]);
        ensure(Array.isArray(probe.result)&&probe.result.length===0);
        await main.query('ROLLBACK');
        ensure(!(await one(peer,'SELECT EXISTS(SELECT FROM horizontal.claim_fences WHERE campaign_id=$1) found',[id])).found);
        phase='verify unassigned writes are rejected';
        await begin(main);
        await main.query(primaryUp);
        const page='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
        const {bucket}=await one(main,"SELECT horizontal.bucket_for($1,'synthetic-link') bucket",[page]);
        let rejected=false;
        try{
            await main.query(`INSERT INTO horizontal_peer.write_batch(relation_name,page_id,items,operation)
                VALUES('contacts',$1,$2,'merge') RETURNING result`,[page,JSON.stringify([{page_id:page,psid:'synthetic-link',bucket,epoch:1}])]);
        }catch(e){if(e.code!=='40001')throw e;rejected=true;}
        await main.query('ROLLBACK');
        ensure(rejected);
        phase='activate guarded command tables';
        await begin(main);
        await main.query(primaryUp);
        commitAttempt=true;
        await main.query('COMMIT');
        ensure((await baseline()).installed);
        await begin(main);
        const audit=await verify(true);
        await main.query('ROLLBACK');
        console.log({writable:true,scope:'five private command views',remoteRollback:true,unassignedRejected:true,...audit});
    }catch(e){
        await main.query('ROLLBACK').catch(()=>{});
        if(peerCommitted&&!commitAttempt){
            await begin(peer);
            await peer.query(db2Down);
            await peer.query('COMMIT');
            console.log({peerReadOnlyRestored:true});
        }
        throw e;
    }
}
async function run(){
    const arg=process.argv[2]??'--check';
    ensure(['--check','--install','--enable-writes'].includes(arg)&&process.argv.length<=3&&init&&views&&peerDown&&split>0&&verifyAt>split);
    phase='verified SQL connections';
    const {connectionString}=validateUsageAuditTarget({...process.env,DATABASE_POOLER_URL_6543:null},primaryRef);
    main=await connect(primaryRef,connectionString);
    peer=await connect(peerRef,process.env.TOKKO_DB2_DATABASE_POOLER_URL_5432);
    for(const db of clients)ensure((await one(db,"SELECT pg_try_advisory_lock(hashtextextended('tokko.routing.install',0)) locked")).locked);
    const initial=await baseline();
    if(initial.installed){
        const writable=(await one(main,'SELECT max(version) v FROM horizontal.routing_migrations')).v==='20261229_003';
        await begin(main);
        const audit=await verify(writable);
        await main.query('ROLLBACK');
        console.log({installed:true,audit:true,writable,...audit});
        if(arg==='--enable-writes'&&!writable)await enableWrites();
        return;
    }
    ensure(arg!=='--enable-writes');
    if(arg==='--check'){console.log({installed:false,readOnly:true,baseline:initial});return;}
    phase='backup';
    const backup=await catalog();
    ensure(backup.grants.length>13&&backup.source.length>=4);
    const dir='.vercel/private-backups/horizontal-routing-'+Date.now();
    fs.mkdirSync(dir,{mode:0o700});
    const saved=JSON.stringify({initial,backup});
    fs.writeFileSync(dir+'/before.json',saved,{mode:0o600,flag:'wx'});
    fs.writeFileSync(dir+'/routing-down.sql',sql('routing-down'),{mode:0o600,flag:'wx'});
    ensure(fs.readFileSync(dir+'/before.json','utf8')===saved);
    const secret=randomBytes(48).toString('hex');
    phase='peer rollback rehearsal';
    await begin(peer,secret);
    await peer.query(initPeer);
    await validateRole();
    phase='peer reverse migration';
    await peer.query(peerDown);
    await peer.query('ROLLBACK');
    phase='coordinator rollback rehearsal';
    await begin(main,secret);
    await main.query(initMain);
    await main.query(mainDown.split('-- BASE ONLY')[1]);
    await main.query('ROLLBACK');
    ensure(JSON.stringify(await baseline())===JSON.stringify(initial)&&JSON.stringify(await catalog())===JSON.stringify(backup));
    console.log({backupVerified:true,ownerRollback:true,coordinatorRollback:true});
    phase='peer link';
    await begin(peer,secret);
    await peer.query(initPeer);
    await validateRole();
    await peer.query('COMMIT');
    undoPeer=true;
    // IMPORT requires the remote login to have committed. Rehearse a complete
    // install and reversal on the primary before preserving its mapping.
    for(const rehearsal of [true,false]){
        phase='coordinator metadata';
        await begin(main,secret);
        await main.query(initMain);
        phase='verified TLS import';
        await main.query(installViews);
        const audit=await verify();
        if(rehearsal){
            phase='complete reverse migration';
            await main.query(mainDown);
            await main.query('ROLLBACK');
            console.log({fullRollback:true,...audit});
        }else{
            phase='coordinator commit';
            mainCommitStarted=true;
            await main.query('COMMIT');
            undoPeer=false;
        }
    }
    ensure((await baseline()).installed);
    await begin(main);
    const audit=await verify();
    await main.query('ROLLBACK');
    phase='unchanged legacy procedures';
    ensure(JSON.stringify((await catalog()).source)===JSON.stringify(backup.source));
    console.log({installed:true,readOnlyLink:true,...audit});
}
try{await run()}catch(e){
    console.error({phase,code:e.code||'guard',position:e.position});
    process.exitCode=1;
    for(const db of clients)await db.query('ROLLBACK').catch(()=>{});
    if(undoPeer&&!mainCommitStarted){
        try{
            ensure((await one(main,"SELECT to_regnamespace('horizontal') IS NULL AND to_regnamespace('horizontal_peer') IS NULL AS safe")).safe);
            await begin(peer);
            await peer.query(peerDown);
            await peer.query('COMMIT');
            console.log({peerRestored:true});
        }catch{console.error('Check peer ledger before retrying');}
    }
}finally{
    for(const db of clients)await db.end().catch(()=>{});
}
