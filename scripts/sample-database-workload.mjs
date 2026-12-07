import pg from 'pg';
import { setTimeout as delay } from 'node:timers/promises';
import { validateUsageAuditTarget } from './audit-database-usage.mjs';

// Two short read-only transactions. No open connection while waiting and no reset of shared counters.
const [target, interval = '60'] = process.argv.slice(2);
const seconds = Number(interval);
if (!Number.isSafeInteger(seconds) || seconds < 1) throw Error('Supply a positive sample duration in seconds.');
const { connectionString } = validateUsageAuditTarget(process.env, target);
async function snapshot() {
    const db = new pg.Client({ connectionString, ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 8000 });
    try {
        await db.connect();
        await db.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
        await db.query("SET LOCAL statement_timeout='5s'");
        const info = (await db.query('SELECT stats_reset, dealloc FROM extensions.pg_stat_statements_info')).rows[0];
        const rows = (await db.query(`SELECT queryid, userid, toplevel, calls,total_exec_time,rows,shared_blks_read,
            temp_blks_written,wal_bytes FROM extensions.pg_stat_statements
            WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database())`)).rows;
        return { info, rows, at: Date.now() };
    } finally { await db.end(); }
}
try {
    const before = await snapshot();
    await delay(seconds * 1000);
    const after = await snapshot();
    if (JSON.stringify(before.info) !== JSON.stringify(after.info)) throw Error('COUNTERS_RESET_OR_EVICTED');
    const key = row => [row.queryid,row.userid,row.toplevel].join('/');
    const prior = new Map(before.rows.map(row=>[key(row),row]));
    const statements = after.rows.flatMap(row => {
        const previous = prior.get(key(row));
        const delta = field => Number(row[field])-Number(previous?.[field] ?? 0);
        if (delta('calls') < 0 || delta('total_exec_time') < 0) throw Error('COUNTERS_RESET_OR_EVICTED');
        return delta('calls') ? [{ id:row.queryid,calls:delta('calls'),database_ms:Math.round(delta('total_exec_time')),
            rows:delta('rows'),blocks_read:delta('shared_blks_read'),temp_blocks_written:delta('temp_blks_written'),
            wal_bytes:delta('wal_bytes') }] : [];
    }).sort((a,b)=>b.database_ms-a.database_ms);
    console.log(JSON.stringify({ target, started_at:new Date(before.at).toISOString(), ended_at:new Date(after.at).toISOString(),
        sampled_ms:after.at-before.at, statements }));
} catch (error) {
    console.error(error.message === 'COUNTERS_RESET_OR_EVICTED' ? error.message : 'Database workload sampling failed.');
    process.exitCode = 1;
}
