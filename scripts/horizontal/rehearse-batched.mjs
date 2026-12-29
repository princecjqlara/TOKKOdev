// Isolated restored pair only. Never call an HTTP endpoint or a sender.
import {clone,close,ensure,sql} from './clone-client.mjs';
import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
let phase='scope';
try {
    const main=await clone('primary'),peer=await clone('db2');
    const one=async(db,q,args=[]) => (await db.query(q,args)).rows[0];
    const count=async()=>Promise.all([main,peer].map(db=>one(db,
        "SELECT count(*) n,count(*) FILTER(WHERE status='pending') pending FROM horizontal.campaign_recipients")));
    const baseline=await count();
    phase='install';
    for(const db of [peer,main]){
        if((await one(db,"SELECT strpos(prosrc,'BETWEEN 501 AND 20000')>0 installed FROM pg_proc WHERE oid='horizontal.process_recipients()'::regprocedure")).installed)continue;
        await db.query('BEGIN');
        await db.query(sql('batched-owner'));
        if(db===main)await db.query(sql('batched-audience')+sql('batched-inquiries'));
        await db.query('COMMIT');
    }
    if(!(await one(main,"SELECT to_regprocedure('public.tokko_horizontal_selection(uuid,uuid[])') IS NOT NULL installed")).installed)
        await main.query(sql('batched-selection'));
    const {page,actor}=await one(main,`SELECT page_id page,created_by actor FROM public.campaigns
        WHERE created_by IS NOT NULL ORDER BY total_recipients DESC LIMIT 1`);
    const {n}=await one(main,'SELECT count(*)::int n FROM public.contacts WHERE page_id=$1 AND psid<>\'\'',[page]);
    phase='specific';
    await main.query('BEGIN');
    const selected=(await one(main,'SELECT array_agg(id) ids FROM (SELECT id FROM public.contacts WHERE page_id=$1 LIMIT 5000) t',[page])).ids;
    const id=randomUUID();
    await main.query("INSERT INTO public.campaigns(id,page_id,name,message_text,created_by,status,total_recipients) VALUES($1,$2,'Test','Rehearsal',$3,'draft',$4)",[id,page,actor,selected.length]);
    await main.query('SET LOCAL ROLE service_role');
    const valid=async items=>(await one(main,"SELECT public.tokko_horizontal_selection($1,$2) ok",[page,items])).ok;
    ensure(await valid(selected));
    ensure(!await valid([selected[0],randomUUID()]));
    for(let i=0;i<2;i++)ensure((await one(main,"SELECT public.tokko_horizontal_enqueue_recipients($1,$2) n",
        [id,JSON.stringify(selected.map(contact_id=>({contact_id})))])).n===selected.length);
    await main.query('ROLLBACK');
    console.log({phase,verified:selected.length,replay:true});
    if(process.argv.includes('--specific-only')){
        ensure(JSON.stringify(baseline)===JSON.stringify(await count()));
        writeFileSync(resolve('.vercel/private-backups',process.argv[2],'rehearsal','specific-passed'),new Date().toISOString());
    } else {
    for(const limit of [1000,null]){
        phase=limit?'slice':'full';
        await main.query('BEGIN; SET LOCAL ROLE service_role');
        const start=Date.now();
        const row=await one(main,`SELECT * FROM public.create_filtered_tracked_bulk_campaign(
            $1,$2,'Rollback rehearsal','Test',p_slice_limit=>$3)`,[page,actor,limit]);
        const ms=Date.now()-start;
        await main.query('RESET ROLE');
        const result=await one(main,`SELECT count(*)::int recipients,count(DISTINCT contact_id)::int unique_ids,
            count(*) FILTER(WHERE status<>'pending')::int bad
            FROM public.campaign_recipients WHERE campaign_id=$1`,[row.campaign_id]);
        ensure(row.total_matched===n&&row.recipient_count===Math.min(n,limit??n)
            &&result.recipients===row.recipient_count&&result.unique_ids===result.recipients&&!result.bad);
        await main.query('ROLLBACK');
        ensure(JSON.stringify(baseline)===JSON.stringify(await count()));
        console.log({phase,ms,...result});
    }
    phase='review';
    await main.query('BEGIN; SET LOCAL ROLE service_role');
    const review=async confirm=>(await one(main,`SELECT public.tokko_review_bulk_campaign(
        $1,$2,'Rehearsal','Test',null,null,null,'{}','{}','{}',null,null,'include',0,null,$3) result`,[page,actor,confirm])).result;
    let draft=await review(null);
    if(draft.unavailable_count)draft=await review(draft.unavailable_count);
    ensure(draft.recipient_count+draft.skipped===n);
    await main.query('ROLLBACK');
    ensure(JSON.stringify(baseline)===JSON.stringify(await count()));
    console.log({phase,recipients:draft.recipient_count,skipped:draft.skipped});
    for(const table of ['horizontal','horizontal_peer']){
        phase='checkpoint '+table;
        await main.query('BEGIN');
        const c=await one(main,`SELECT page_id,psid,id FROM ${table}.live_contacts WHERE last_inbound_at>now()-interval '7 days' LIMIT 1`);
        ensure(c);
        const lease=randomUUID(),cid=randomUUID(),mid=randomUUID();
        await main.query('DELETE FROM app_private.messaging_scan_batches WHERE page_id=$1',[c.page_id]);
        await main.query(`UPDATE public.pages SET messaging_auto_tag_owner=$2,messaging_auto_tag_enabled=true,
            messaging_auto_tag_scan_started_at=now(),messaging_auto_tag_lease_until=now()+interval '5 minutes' WHERE id=$1`,[c.page_id,lease]);
        await main.query('SET LOCAL ROLE service_role');
        const call=async(action,data)=>(await one(main,'SELECT public.messaging_scan_checkpoint($1,$2,$3,$4) j',[c.page_id,lease,action,data])).j;
        const state=await call('start',{since:new Date().toISOString(),conversations:[{id:cid,psid:c.psid},{id:randomUUID(),psid:'synthetic'}]});
        ensure(state.conversations.filter(s=>!s.done).length===1);
        const event={message_id:mid,kind:'inbound',occurred_at:new Date(Date.now()-5000).toISOString(),collector:'saved_history'};
        const saved=await call('history',{conversation_id:cid,revision:0,events:[event,{...event,kind:'outbound',message_id:randomUUID()}],done:true});
        ensure(saved.conversations.every(s=>s.done));
        await call('finish',{});
        await main.query('SELECT public.record_tokko_inquiry_events($1,$2,$3,false)',[c.page_id,c.id,JSON.stringify([event])]);
        await main.query('RESET ROLE');
        ensure((await one(main,`SELECT count(*)::int n FROM public.tokko_inquiry_events
            WHERE page_id=$1 AND contact_id=$2 AND message_digest=sha256(convert_to($3,'UTF8'))`,[c.page_id,c.id,mid])).n===1);
        await main.query('ROLLBACK');
        console.log({phase,success:true});
    }
    writeFileSync(resolve('.vercel/private-backups',process.argv[2],'rehearsal','batched-passed'),new Date().toISOString());
    }
} catch(e) {
    console.error({phase,code:e.code||e.name,position:e.position,line:e.stack?.match(/rehearse-batched.mjs:(\d+)/)?.[1],
        category:e.message.match(/^(?:column|function|relation|syntax error at or near|record|permission denied for|invalid reference to|missing FROM-clause entry for) [a-zA-Z0-9_.,:() type" -]{1,95}/)?.[0],
        where:e.where?.split('\n').filter(x=>x.startsWith('PL/pgSQL function')).slice(-5)});
    process.exitCode=1;
} finally {await close()}
