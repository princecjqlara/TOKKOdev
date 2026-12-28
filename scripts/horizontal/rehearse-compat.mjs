// Install and validate the coordinator in the same transaction as adoption.
import {ensure,sql} from './clone-client.mjs';
import {ownerCommands} from './owner-upgrade.mjs';
import {relations} from './move.mjs';
let phase='guard';
const one=async(db,q,args=[])=> (await db.query(q,args)).rows[0];
export async function compatibility(p,b,expected){
  try{
    const adopted=await one(p,`SELECT to_regclass('horizontal.contacts') IS NOT NULL
        AND to_regclass('public.contacts') IS NULL AND (SELECT count(*) FROM horizontal.buckets)=2048 AS ok`);
    ensure(adopted.ok);
    for(const db of [p,b])ensure((await one(db,"SELECT count(*)::int n FROM horizontal.buckets WHERE active")).n===2048);
    ensure((await one(p,"SELECT has_schema_privilege('service_role','public','USAGE') ok")).ok);
    // Existing contact_id and Page indexes follow their tables across schemas.
    const store=sql('store').replace(/^CREATE INDEX (campaign_contact|outbound_contact|failure_contact|workflow_contact|contacts_recent) .*;$/gm,'');
    for(const [name,ddl] of [
        ['owner store',store],['queue',sql('queue')],['owner commands',ownerCommands()],
        ['compat',sql('compat')],['writes',sql('write-coordinator')],
        ['recipient',sql('recipient-coordinator')],['claims',sql('claims').split('-- COORDINATOR ONLY')[1]],
        ['mutations',sql('mutations').split('-- COORDINATOR ONLY')[1]],
        ...['insights-coordinator','relationships','import','audience','retention','parents'].map(n=>[n,sql(n)])
    ]){
        phase=name;
        await p.query(ddl);
    }
    phase='layout';
    const {rows:diff}=await p.query(`WITH cols AS (
            SELECT c.relname,c.relnamespace,array_agg((a.attname,a.atttypid,a.atttypmod)::text ORDER BY a.attnum) names
            FROM pg_class c JOIN pg_attribute a ON c.oid=a.attrelid AND a.attnum>0 AND NOT a.attisdropped
            WHERE c.relnamespace IN ('horizontal'::regnamespace,'horizontal_peer'::regnamespace)
            GROUP BY c.relname,c.relnamespace)
        SELECT a.relname FROM cols a LEFT JOIN cols b ON a.relname=b.relname AND b.relnamespace='horizontal'::regnamespace
        WHERE a.relnamespace='horizontal_peer'::regnamespace AND a.names IS DISTINCT FROM b.names`);
    if(diff.length)console.error('Mismatched column layouts',diff.map(x=>x.relname));
    ensure(!diff.length);
    phase='both owners';
    const totals={};
    for(const t of relations){
        const count=async db=>(await one(db,'SELECT count(*)::int n FROM horizontal.'+t)).n;
        const a=await count(p),other=await count(b);
        const merged=(await one(p,'SELECT count(*)::int n FROM '+(t==='contact_interaction_hourly_stats'?'app_private':'public')+'.'+t)).n;
        ensure(a+other===merged&&merged===expected[t]);
        totals[t]=[a,other,merged];
    }
    console.log(totals);
    phase='scope and duplicates';
    const stats=await one(p,`SELECT (SELECT count(*)::int FROM (SELECT page_id,psid FROM public.contacts
            GROUP BY page_id,psid HAVING count(*)>1) x) duplicates,
        count(*) FILTER(WHERE c.id IS NULL OR c.page_id IS DISTINCT FROM a.page_id)::int broken,
        count(*) FILTER(WHERE a.last_error LIKE 'Stopped manually.%')::int stopped,
        count(*) FILTER(WHERE r.status='pending')::int pending,count(DISTINCT (r.campaign_id,r.contact_id))::int members
        FROM public.campaign_recipients r LEFT JOIN public.campaigns a ON a.id=r.campaign_id
        LEFT JOIN public.contacts c ON c.id=r.contact_id`);
    ensure(!stats.duplicates&&!stats.broken&&stats.members===stats.pending&&stats.members===totals.campaign_recipients[2]);
    ensure(stats.stopped===expected.stopped);
    console.log(stats);
    phase='legacy profile match';
    const profiles=await one(p,`SELECT count(*)::int n,
        count(*) FILTER(WHERE c.id IS NULL OR (to_jsonb(c)-'profile_pending'-'profile_version') IS DISTINCT FROM r.body)::int different
        FROM tokko_operator.remote_profiles r LEFT JOIN public.contacts c
        ON c.id=r.contact_id AND c.page_id=r.page_id AND c.psid=r.psid`);
    ensure(!profiles.different&&profiles.n===expected.profiles);
    phase='resync';
    await p.query('SAVEPOINT smoke');
    const sample=(await p.query(`SELECT id,page_id,psid FROM horizontal_peer.live_contacts LIMIT 1`)).rows[0];
    await p.query('SET LOCAL ROLE service_role');
    for(let retry=0;retry<2;retry++){
        const {id}=await one(p,"SELECT public.tokko_horizontal_upsert_contacts($1,$2,false)->0->>'id' id",
            [sample.page_id,JSON.stringify([{page_id:sample.page_id,psid:sample.psid}])]);
        ensure(id===sample.id);
    }
    await p.query('ROLLBACK TO SAVEPOINT smoke');
    console.log({profiles:profiles.n,resyncPreservesID:true});
}catch(e){
    const detail=String(e.message).match(/^(?:cannot change (?:name|return type|data type|type)|cannot remove parameter defaults|relation|function|column|constraint|table|schema|type|role|trigger|index|syntax error|permission denied)[a-zA-Z0-9_.,:() type" -]{0,140}/);
    console.error({phase,code:e.code||e.name,position:e.position,detail:detail?.[0],line:e.stack?.match(/rehearse-compat\.mjs:(\d+)/)?.[1]});
    throw e;
  }
}
