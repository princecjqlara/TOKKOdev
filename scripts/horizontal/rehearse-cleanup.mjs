// Local restored pair only. Reconcile every remote profile before clearing
// the old payloads. Keep campaign blocks, delivery history, leases and Stops.
import {clone,close,ensure} from './clone-client.mjs';
import {relations} from './move.mjs';
const one=async(db,s)=>(await db.query(s)).rows[0];
const size=async db=>Number((await one(db,'SELECT pg_database_size(current_database()) bytes')).bytes);
let phase='guard';
try{
    const p=await clone('primary'),b=await clone('db2');
    const check=async()=>{
        const stats=await one(p,`SELECT (SELECT count(*)::int FROM public.contacts) contacts,
          (SELECT count(DISTINCT (page_id,psid))::int FROM public.contacts) unique_contacts,
          count(*)::int recipients,count(DISTINCT(r.campaign_id,r.contact_id))::int memberships,
          count(*) FILTER(WHERE c.last_error LIKE 'Stopped manually.%')::int stopped,
          count(*) FILTER(WHERE r.status IS DISTINCT FROM 'pending' OR r.claim_token IS NOT NULL OR r.claimed_at IS NOT NULL
              OR c.status IS DISTINCT FROM 'draft' OR a.id IS NULL OR a.page_id IS DISTINCT FROM c.page_id)::int invalid
          FROM public.campaign_recipients r LEFT JOIN public.campaigns c ON c.id=r.campaign_id
          LEFT JOIN public.contacts a ON a.id=r.contact_id`);
        ensure(!stats.invalid&&stats.contacts===stats.unique_contacts&&stats.recipients===stats.memberships);
        return stats;
    };
    ensure((await one(p,`SELECT horizontal.assert_layout() AND
        (SELECT count(*) FROM horizontal.owners WHERE node='db2' AND state='ready')=2048
        AND NOT EXISTS(SELECT FROM horizontal.dispatch_holds)
        AND NOT EXISTS(SELECT FROM tokko_operator.profile_retired)
        AND EXISTS(SELECT FROM tokko_operator.profile_control WHERE mode='off' AND NOT readers_verified) ok`)).ok);
    const before=await check(),start=[await size(p),await size(b)];
    phase='full profile equality';
    const {compared,different}=await one(p,`SELECT count(*)::int compared,
        count(*) FILTER(WHERE c.id IS NULL OR (to_jsonb(c)-'profile_pending'-'profile_version') IS DISTINCT FROM r.body)::int different
        FROM tokko_operator.remote_profiles r LEFT JOIN public.contacts c
        ON c.id=r.contact_id AND c.page_id=r.page_id AND c.psid=r.psid`);
    ensure(compared>0&&!different);
    phase='archive retirement';
    await b.query('BEGIN');
    ensure((await one(b,`SELECT NOT EXISTS(SELECT FROM tokko_store.profile_updates)
        AND NOT EXISTS(SELECT FROM tokko_store.objects)
        AND NOT EXISTS(SELECT FROM horizontal.queue_leases)
        AND (SELECT count(*) FROM horizontal.buckets WHERE active)=2048 ok`)).ok);
    ensure((await b.query('DELETE FROM tokko_store.contact_profiles')).rowCount===compared);
    await b.query('DELETE FROM tokko_store.directory;DELETE FROM tokko_store.directory_receipts');
    await b.query('COMMIT');
    phase='compact drained relations';
    for(const t of ['tokko_inquiry_events','campaign_delivery_failures','campaign_recipients','contact_tags','contacts']){
        ensure(relations.includes(t));
        const {peak}=await one(p,"SELECT pg_database_size(current_database())+pg_total_relation_size($1::regclass) peak",['horizontal.'+t]);
        ensure(Number(peak)<475000000);
        await p.query('VACUUM (FULL, ANALYZE) horizontal.'+t);
    }
    for(const t of ['contact_profiles','directory','directory_receipts'])await b.query('VACUUM (FULL, ANALYZE) tokko_store.'+t);
    phase='reconcile';
    ensure(JSON.stringify(before)===JSON.stringify(await check()));
    console.log({compared,different,start,after:[await size(p),await size(b)],...before});
}catch(e){console.error({phase,code:e.code||e.name,step:e.stack?.match(/rehearse-cleanup\.mjs:(\d+)/)?.[1]});process.exitCode=1;}
finally{await close()}
