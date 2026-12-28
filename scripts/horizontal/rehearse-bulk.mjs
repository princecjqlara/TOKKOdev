// Exercise the bulk draft RPC on the converted, isolated pair. No delivery calls.
import {clone,close,ensure} from './clone-client.mjs';
let phase='local scope';
try{
    const p=await clone('primary'),b=await clone('db2');
    const one=async(db,s,a=[])=>(await db.query(s,a)).rows[0];
    const context=await one(p,`SELECT page_id,created_by FROM public.campaigns
        WHERE status='draft' AND created_by IS NOT NULL ORDER BY total_recipients DESC LIMIT 1`);
    ensure(context);
    const state=async()=>Promise.all([one(p,`SELECT count(*) n,count(*) FILTER(WHERE a.last_error LIKE 'Stopped manually.%') stopped
        FROM horizontal.campaign_recipients r JOIN public.campaigns a ON r.campaign_id=a.id`),
        one(b,'SELECT count(*) n FROM horizontal.campaign_recipients')]);
    const before=await state();
    phase='draft';
    await p.query("BEGIN; SET LOCAL ROLE service_role");
    const started=Date.now();
    const {campaign_id,recipient_count,total_matched}=await one(p,`SELECT * FROM public.create_filtered_tracked_bulk_campaign(
        $1,$2,'Rehearsal draft','Local validation',p_slice_limit=>1000)`,[context.page_id,context.created_by]);
    const elapsed=Date.now()-started;
    phase='readback';
    const publicRows=await one(p,`SELECT count(*)::int n,count(DISTINCT contact_id)::int unique_count
        FROM public.campaign_recipients WHERE campaign_id=$1 AND status='pending'`,[campaign_id]);
    ensure(publicRows.n===recipient_count&&publicRows.unique_count===recipient_count&&recipient_count===Math.min(1000,total_matched));
    await p.query('RESET ROLE');
    const owners=await one(p,`SELECT (SELECT count(*)::int FROM horizontal.campaign_recipients WHERE campaign_id=$1) local_count,
        (SELECT count(*)::int FROM horizontal_peer.live_campaign_recipients WHERE campaign_id=$1) remote_count`,[campaign_id]);
    ensure(owners.local_count>0&&owners.remote_count>0&&owners.local_count+owners.remote_count===recipient_count);
    phase='rollback';
    await p.query('ROLLBACK');
    ensure(JSON.stringify(before)===JSON.stringify(await state()));
    ensure(!(await one(p,'SELECT 1 FROM public.campaigns WHERE id=$1',[campaign_id])));
    console.log({recipient_count,...owners,elapsed,rolledBack:true});
}catch(e){
    console.error({phase,code:e.code||e.name,step:e.stack?.match(/rehearse-bulk\.mjs:(\d+)/)?.[1],
        detail:e.message.match(/^(?:permission denied for|relation|column|function) [a-zA-Z0-9_.,:() type" -]{0,100}/)?.[0]});
    process.exitCode=1;
}finally{await close()}
