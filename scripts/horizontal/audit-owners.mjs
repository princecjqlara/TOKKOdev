// Aggregate only. Never return contact keys or queue contents to the console.
import {connect} from './backup-pair.mjs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {createHash} from 'node:crypto';
const children=['contact_tags','workflow_automation_states','outbound_message_events','tokko_inquiry_events',
    'campaign_recipients','contact_interaction_hourly_stats','campaign_delivery_failures'];
export async function inspect(db,i){
    const q=async s=>(await db.query(s)).rows[0];
    const counts={};
    for(const name of children){
        const page=['outbound_message_events','tokko_inquiry_events','contact_interaction_hourly_stats'].includes(name);
        counts[name]=await q(`SELECT count(*)::int total,count(*) FILTER(WHERE c.id IS NULL)::int broken
            FROM horizontal.${name} d LEFT JOIN horizontal.contacts c
            ON d.contact_id=c.id ${page?'AND d.page_id=c.page_id':''}`);
        if(counts[name].broken)throw Error('broken reference');
    }
    const summary=await q(`SELECT pg_database_size(current_database()) bytes,
        (SELECT max(version) FROM horizontal.routing_migrations) routing,
        (SELECT max(version) FROM ${i?'tokko_store':'app_private'}.schema_migrations) application,
        (SELECT count(*) FROM horizontal.buckets WHERE active) buckets,
        (SELECT count(*) FROM horizontal.queue_leases) leases,
        (SELECT count(*) FROM horizontal.receipt_outbox WHERE acknowledged_at IS NULL) receipts,
        (SELECT count(*) FROM horizontal.campaign_recipients WHERE status='pending') pending,
        (SELECT count(*) FROM horizontal.campaign_recipients WHERE status='processing' OR claim_token IS NOT NULL) claims,
        (SELECT count(*) FROM pg_namespace WHERE nspname IN ('horizontal','horizontal_peer') AND
            (has_schema_privilege('anon',oid,'usage') OR has_schema_privilege('authenticated',oid,'usage')
            OR has_schema_privilege('service_role',oid,'usage'))) exposed,
        count(*)::int contacts,count(*) FILTER(WHERE b.bucket IS NULL OR c.bucket<>horizontal.bucket_for(page_id,psid))::int misplaced
        FROM horizontal.contacts c LEFT JOIN horizontal.buckets b ON b.bucket=c.bucket AND b.active`);
    if(summary.misplaced||Number(summary.exposed))throw Error('owner');
    // Comparing sorted bucket digests verifies the entire queue without exporting membership keys.
    const digest=(await q(`SELECT md5(string_agg(h,'' ORDER BY k)) d FROM (
        SELECT c.bucket k,md5(string_agg(md5(to_jsonb(r)::text),'' ORDER BY r.campaign_id,r.contact_id)) h
        FROM horizontal.campaign_recipients r JOIN horizontal.contacts c ON c.id=r.contact_id GROUP BY c.bucket
    ) v`)).d;
    const placement=(await db.query("SELECT bucket,epoch FROM horizontal.buckets WHERE active ORDER BY bucket")).rows;
    const fingerprint=createHash('sha256').update(JSON.stringify({digest,placement})).digest('hex');
    console.log({owner:i?'db2':'primary',summary,counts});
    return {fingerprint,placement};
}
export async function audit(clients){
    const [m,b]=clients;
    for(const d of clients)await d.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL timezone='UTC'; SET LOCAL statement_timeout='25s'");
    try{
        const results=await Promise.all([inspect(m,0),inspect(b,1)]);
        for(const [i,node] of ['primary','db2'].entries()){
            const r=await m.query("SELECT bucket,epoch FROM horizontal.owners WHERE node=$1 AND state='ready' ORDER BY bucket",[node]);
            if(JSON.stringify(r.rows)!==JSON.stringify(results[i].placement))throw Error('layout');
        }
        if(results[0].placement.length+results[1].placement.length!==4096)throw Error('buckets');
        return results.map(v=>v.fingerprint);
    }finally{for(const d of clients)await d.query('ROLLBACK').catch(()=>{});}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
    const clients=[];
    try{for(const i of [0,1])clients.push(await connect(i));await audit(clients);}
    catch(e){console.error('Owner audit failed',e.code||e.name);process.exitCode=1;}
    finally{for(const db of clients)await db.end().catch(()=>{});}
}
