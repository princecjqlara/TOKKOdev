// Restored, ACL-restricted loopback pair only. No live jobs or external connections.
import {clone,close,ensure,sql} from './clone-client.mjs';
import {onlineSql} from './online-sql.mjs';
import {terminalSql} from './terminal-sql.mjs';
import {randomBytes} from 'node:crypto';
let step='connect';
try{
    const m=await clone('primary'),b=await clone('db2');
    const query=async(db,s)=>(await db.query(s)).rows[0];
    const totals=()=>query(m,`SELECT (SELECT count(*) FROM public.contacts) people,
        count(*) members,count(*) FILTER(WHERE c.last_error LIKE 'Stopped manually.%') stopped,
        count(*) FILTER(WHERE r.status='pending') pending FROM public.campaign_recipients r
        JOIN public.campaigns c ON c.id=r.campaign_id`);
    const before=await totals();
    const pw=randomBytes(32).toString('hex');
    await b.query("ALTER ROLE tokko_horizontal_link LOGIN PASSWORD '"+pw+"'");
    await m.query("ALTER USER MAPPING FOR CURRENT_USER SERVER tokko_horizontal_store OPTIONS(SET user 'tokko_horizontal_link',SET password '"+pw+"')");
    await m.query(`CREATE OR REPLACE FUNCTION cron.alter_job(job_id bigint,command text)
        RETURNS void LANGUAGE sql AS $$ UPDATE cron.job j SET command=$2 WHERE jobid=$1 $$;
        INSERT INTO cron.job(jobid,jobname,active,schedule,command)
            VALUES(1,'tokko-owner-capacity',true,'22 */4 * * *','SELECT horizontal.check_capacity()')`);
    try{
        for(const [version,render] of [['online',onlineSql],['terminal',terminalSql]]){
            for(const [node,db] of [['db2',b],['primary',m]]){
                step=version+' '+node;
                const ddl=render(node).replaceAll("'host=db.loqtapnuzakkpadpdpqn.supabase.co','sslmode=verify-full'",
                    "'host=127.0.0.1','port=55839'");
                const last=await query(db,'SELECT max(version) v FROM horizontal.routing_migrations');
                const target=ddl.match(/VALUES\('(20261229_\d+)'\);\s*$/)[1];
                if(last.v>=target)continue;
                await db.query('BEGIN;'+ddl+'\nROLLBACK;');
                ensure((await query(db,'SELECT max(version) v FROM horizontal.routing_migrations')).v===last.v);
                await db.query('BEGIN;'+ddl+'\nCOMMIT;');
                console.log({step,target});
                ensure(JSON.stringify(before)===JSON.stringify(await totals()));
            }
        }
        step='layout';
        await m.query("UPDATE cron.job SET command='CALL horizontal.online_tick()'");
        ensure((await query(m,'SELECT horizontal.online_exclusion() e')).e===-1);
        await m.query("CALL horizontal.online_tick()");
        console.log((await query(m,"SELECT public.tokko_capacity_status() info")).info);
        step='maintenance';
        await m.query('BEGIN');
        const started=Date.now();
        const report=await query(m,"SELECT app_private.run_database_maintenance() result");
        console.log({status:report.result.status,deleted:report.result.rows_deleted,ms:Date.now()-started});
        ensure(report.result.status==='success');
        ensure(JSON.stringify(before)===JSON.stringify(await totals()));
        await m.query('ROLLBACK');
        step='copy both directions';
        for(const [src,dest] of [[b,m],[m,b]]){
            await src.query('BEGIN');await dest.query('BEGIN');
            const {bucket,epoch}=await query(src,`SELECT c.bucket,b.epoch FROM horizontal.contacts c
                JOIN horizontal.buckets b USING(bucket) JOIN horizontal.tokko_inquiry_events e ON c.id=e.contact_id
                GROUP BY c.bucket,b.epoch ORDER BY count(*) DESC LIMIT 1`);
            const {rows:[{body}]}=await src.query('SELECT horizontal.online_snapshot($1,$2)::text body',[bucket,epoch]);
            const {rows:[{ok}]}=await dest.query('SELECT horizontal.online_copy($1,$2,$3)::text=$3::jsonb::text ok',
                [bucket,Number(epoch)+1,body]);
            ensure(ok);
            await src.query('ROLLBACK');await dest.query('ROLLBACK');
        }
        console.log({rehearsed:true,before});
    }finally{
        await m.query('ROLLBACK');await b.query('ROLLBACK');
        await m.query('DELETE FROM cron.job WHERE jobid=1');
    }
}catch(e){
    console.error({step,code:e.code||e.name,routine:e.routine,position:e.position,
        at:e.where?.match(/function [a-z_.]+/g),line:e.stack?.match(/rehearse-online\.mjs:(\d+)/)?.[1]});
    process.exitCode=1;
}finally{await close()}
