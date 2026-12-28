import { triggerMB } from './automatic.mjs';

// Only empty, churn-heavy relations. Don't rewrite live queues or acquire
// exclusive table locks from unattended maintenance.
const candidates = [
    ['outbound_message_events', 'outbound_message_events_message_id_key'],
    ['outbound_message_events', 'idx_outbound_message_events_page_sent'],
    ['outbound_message_events', 'outbound_message_events_pkey'],
    ['campaign_recipients', 'idx_campaign_recipients_contact_id'],
    ['campaign_recipients', 'campaign_recipients_pkey']
];

export async function compactIdleIndex(db, limitMB) {
    const {rows:[state]} = await db.query(`SELECT pg_database_size(current_database())::float8 AS bytes,
        EXISTS(SELECT FROM public.campaigns WHERE status NOT IN ('draft','completed')) OR
        EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database()
            AND xact_start < now()-interval '30 seconds') OR
        EXISTS(SELECT FROM pg_index WHERE NOT indisvalid) AS busy`);
    if (state.busy || state.bytes < triggerMB*1e6 || state.bytes > limitMB*0.94e6) return 'skipped';
    const {rows} = await db.query(`SELECT c.relname, pg_relation_size(c.oid)::float8 AS bytes,
        t.relname AS parent FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
        JOIN pg_class t ON t.oid=i.indrelid WHERE t.relnamespace='public'::regnamespace
        AND c.relname=ANY($1) AND i.indisvalid AND i.indisready
        AND pg_relation_size(c.oid)>=2000000 ORDER BY bytes DESC`, [candidates.map(pair=>pair[1])]);
    for (const row of rows) {
        const pair=candidates.find(([table,name])=>table===row.parent && name===row.relname);
        if (!pair || state.bytes+row.bytes*1.2 > limitMB*0.96e6) continue;
        const [table,name]=pair;
        if ((await db.query('SELECT 1 FROM public.'+table+' LIMIT 1')).rows.length) continue;
        await db.query('REINDEX INDEX CONCURRENTLY public.'+name);
        const {rows:[post]} = await db.query(`SELECT indisvalid AND indisready AS valid
            FROM pg_index WHERE indexrelid=$1::regclass`, ['public.'+name]);
        if (!post?.valid) throw Error('Maintenance verification failed');
        return name;
    }
    return 'no-eligible-index';
}
