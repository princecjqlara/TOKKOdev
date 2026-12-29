// Read-only. A successful run of the former capacity command is not
// evidence that the new procedure sampled both owners.
import {connect} from './backup-pair.mjs';
let db;
try {
    db=await connect(0);
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout='10s'; SET LOCAL lock_timeout='1s'");
    const {rows:[report]}=await db.query(`
        WITH schedule AS (
            SELECT jobid,active AND schedule='22 */4 * * *'
                AND command='CALL horizontal.online_tick()' AS ready
            FROM cron.job WHERE jobname='tokko-owner-capacity'
        ), run AS (
            SELECT d.start_time,d.end_time,d.status
            FROM cron.job_run_details d JOIN schedule s USING(jobid)
            WHERE d.command='CALL horizontal.online_tick()'
              AND d.start_time>=(SELECT installed_at FROM horizontal.routing_migrations WHERE version='20261229_010')
            ORDER BY d.runid DESC LIMIT 1
        ), maintenance AS (
            SELECT d.status scheduler,d.start_time,d.end_time,
                (SELECT r.status FROM app_private.database_maintenance_runs r
                    WHERE r.started_at BETWEEN d.start_time AND d.end_time
                    ORDER BY r.started_at DESC LIMIT 1) internal
            FROM cron.job j JOIN cron.job_run_details d USING(jobid)
            WHERE j.active AND j.jobname='tokko-database-maintenance'
            ORDER BY d.runid DESC LIMIT 1
        )
        SELECT now() AS observed,
            (SELECT count(*)=1 AND bool_and(ready) FROM schedule)
            AND (SELECT count(*)=1 FROM cron.job WHERE active AND command='CALL horizontal.online_tick()')
            AND NOT EXISTS(SELECT FROM cron.job WHERE active AND jobname IN
                ('tokko-db2-directory','tokko-contact-ownership','tokko-horizontal-balance')) AS schedule_ok,
            w.enabled,w.pending,w.outcome,r.start_time,r.end_time,r.status,
            round(extract(epoch FROM r.end_time-r.start_time),2) seconds,
            c.checked_at,c.flags,c.primary_bytes,c.peer_bytes,
            c.checked_at BETWEEN r.start_time AND r.end_time AS checked_in_run,
            s.measured,s.primary_contacts,s.db2_contacts,s.primary_recipients,s.db2_recipients,s.busy,
            (SELECT count(*) FROM horizontal.online_history WHERE reconciled_at IS NOT NULL) AS completed_moves,
            (SELECT count(*) FROM horizontal.dispatch_holds) AS holds,
            m.start_time maintenance_at,m.scheduler,m.internal,
            round(extract(epoch FROM m.end_time-m.start_time),2) maintenance_seconds
        FROM horizontal.online_control w CROSS JOIN horizontal.capacity c
        LEFT JOIN run r ON true LEFT JOIN maintenance m ON true
        LEFT JOIN LATERAL (SELECT * FROM horizontal.samples
            WHERE measured BETWEEN r.start_time AND r.end_time ORDER BY measured DESC LIMIT 1) s ON true
        WHERE w.singleton AND c.singleton`);
    if(!report)throw Error('Missing state');
    const {schedule_ok,enabled,pending,status,checked_in_run,measured,flags,internal,scheduler}=report;
    const confirmed=Boolean(schedule_ok&&enabled&&!pending&&status==='succeeded'&&checked_in_run&&measured
        &&!(flags&4)&&scheduler==='succeeded'&&internal==='success'
        &&report.observed-report.start_time<5*3600000&&report.observed-report.maintenance_at<90*60000);
    console.log(JSON.stringify({...report,confirmed}));
    if(!confirmed)process.exitCode=2;
} catch(e) {
    console.error('Scheduled verification failed',e.code||e.name);
    process.exitCode=1;
} finally {
    if(db)await db.end().catch(()=>{});
}
