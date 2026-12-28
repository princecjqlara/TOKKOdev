// Local-only permission checks. No network extension or real cron dispatch.
import {clone,close,ensure,sql} from './clone-client.mjs';
import {randomUUID} from 'node:crypto';
import {relations} from './move.mjs';

let phase='local scope';
try{
    const p=await clone('primary'),b=await clone('db2');
    const windowId=randomUUID();
    for(const db of [p,b]){
        phase='install';
        await db.query('BEGIN');
        if(db===p)await db.query(`
            CREATE FUNCTION cron.schedule(text,text,text) RETURNS bigint LANGUAGE sql AS
                'INSERT INTO cron.job(jobid,jobname,active) VALUES(1,$1,true) RETURNING jobid';
            CREATE FUNCTION cron.alter_job(bigint,active boolean) RETURNS void LANGUAGE sql AS
                'UPDATE cron.job SET active=$2 WHERE jobid=$1';`);
        await db.query(db===p?sql('schedule'):sql('schedule').split('-- COORDINATOR ONLY')[0]);
        if(db===p)ensure((await db.query("SELECT NOT active ok FROM cron.job WHERE jobname='tokko-horizontal-balance'")).rows[0].ok);
        phase='role fence';
        await db.query("UPDATE horizontal.balance_window SET window_id=$1,run_until=now()+interval '10 minutes'",[windowId]);
        const {rows:[baseline]}=await db.query("SELECT count(*)::int n FROM horizontal.contacts");
        await db.query("SET SESSION AUTHORIZATION tokko_horizontal_balance;SAVEPOINT fenced");
        let denied=false;
        try{await db.query("SELECT 1 FROM horizontal.contacts LIMIT 1")}catch(e){denied=e.code==='42501'}
        ensure(denied);
        await db.query("ROLLBACK TO fenced");
        phase='window grants';
        await db.query("SELECT pg_advisory_lock_shared(hashtextextended('tokko.horizontal.writers',0))");
        await db.query("SELECT set_config('tokko.balance_window',$1,false)",[windowId]);
        const tables=[...relations,'buckets','campaign_gates','queue_leases','receipt_outbox'];
        if(db===p)tables.push('owners');
        const {rows:[checks]}=await db.query(`SELECT bool_and(horizontal.balance_policy_ready(('horizontal.'||r)::regclass)) ok,
            (SELECT count(*)::int FROM horizontal.contacts) n FROM unnest($1::text[]) r`,[tables]);
        ensure(checks.ok&&checks.n===baseline.n&&checks.n>0);
        if(db===p)ensure((await db.query("SELECT horizontal.balance_ready($1) ok",[windowId])).rows[0].ok);
        console.log({owner:db===p?'primary':'db2',denied,tables:tables.length,visible:checks.n});
        await db.query("ROLLBACK");
    }
}catch(e){console.error({phase,code:e.code||e.name,step:e.stack?.match(/rehearse-schedule\.mjs:(\d+)/)?.[1]});process.exitCode=1;}
finally{await close()}
