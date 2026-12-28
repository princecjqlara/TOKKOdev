import { createHmac, timingSafeEqual } from 'node:crypto';
import { nextMove } from '../../../scripts/horizontal/placement.mjs';
import { moveBucket, relations, snapshot, fingerprint } from '../../../scripts/horizontal/move.mjs';

const projects = { primary: 'ucirfbweulbvjxmvtiox', db2: 'loqtapnuzakkpadpdpqn' };
const path = '/functions/v1/horizontal-balance';
const assertSafe = ok => { if (!ok) throw Error('Unsafe maintenance state'); };
const hashPattern = /^[0-9a-f]{64}$/;
const nodes = Object.keys(projects);
const maxPayload = 4 * 1024 * 1024;
const queryOne = async (db, sql, args = []) => {
    const { rows } = await db.query(sql, args);
    assertSafe(rows.length === 1);
    return rows[0];
};

function authorized(request, key) {
    const issued = request.headers.get('x-tokko-issued');
    const nonce = request.headers.get('x-tokko-nonce');
    const sig = request.headers.get('x-tokko-signature');
    if (request.method !== 'POST' || !hashPattern.test(key) || !hashPattern.test(sig) ||
        !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(nonce) ||
        !/^\d{10}$/.test(issued) || Math.abs(Date.now() / 1000 - Number(issued)) > 30) return null;
    const expected = createHmac('sha256', key).update('horizontal-balance:' + issued + ':' + nonce).digest('hex');
    const bytes = new TextEncoder();
    return timingSafeEqual(bytes.encode(expected), bytes.encode(sig)) ? [nonce, issued] : null;
}

async function inventory(db, windowId) {
    const { size, clear } = await queryOne(db, `
        SELECT pg_database_size(current_database()) size,
            EXISTS(SELECT FROM horizontal.balance_window WHERE window_id=$1
                AND run_until BETWEEN clock_timestamp()+interval '65 seconds' AND clock_timestamp()+interval '1 hour')
            AND EXISTS(SELECT FROM pg_trigger WHERE tgrelid='horizontal.buckets'::regclass
                AND tgname='guard_queue_move' AND tgenabled='O')
            AND NOT EXISTS(SELECT FROM horizontal.queue_leases)
            AND NOT EXISTS(SELECT FROM horizontal.receipt_outbox WHERE acknowledged_at IS NULL)
            AND NOT EXISTS(SELECT FROM horizontal.campaign_gates WHERE active AND lease_until>clock_timestamp())
            AND NOT EXISTS(SELECT FROM horizontal.campaign_recipients
                WHERE status='processing' OR claimed_at IS NOT NULL OR claim_token IS NOT NULL)
            AND NOT EXISTS(SELECT FROM unnest($2::text[]) r WHERE NOT EXISTS(
                SELECT FROM pg_trigger t WHERE t.tgrelid=('horizontal.'||r)::regclass
                  AND t.tgname='balance_fence' AND t.tgenabled='O')
                OR row_security_active(('horizontal.'||r)::regclass)) AS clear`,
        [windowId, [...relations, 'buckets', 'campaign_gates', 'queue_leases', 'receipt_outbox']]);
    assertSafe(clear === true && Number.isSafeInteger(Number(size)) && Number(size) > 0);
    const { rows } = await db.query(`SELECT b.bucket,b.active,b.epoch,count(c.id)::int n
        FROM horizontal.buckets b LEFT JOIN horizontal.contacts c USING(bucket) GROUP BY b.bucket`);
    return { size: Number(size), slots: new Map(rows.map(row => [row.bucket, row])) };
}

async function boundedSnapshot(db, bucket) {
    // Measure the actual serialized rows in Postgres before loading a snapshot
    // into the edge isolate. Include brackets and separators conservatively.
    const parts = relations.map(name => {
        const filter = name === 'contacts' ? 'bucket=$1' :
            'contact_id IN (SELECT id FROM horizontal.contacts WHERE bucket=$1)';
        return '(SELECT 2+coalesce(sum(octet_length(to_jsonb(t)::text)+2),0) FROM horizontal.' + name + ' t WHERE ' + filter + ')';
    });
    const { bytes } = await queryOne(db, 'SELECT ' + parts.join('+') + ' bytes', [bucket]);
    assertSafe(Number.isSafeInteger(Number(bytes)) && Number(bytes) > 0 && Number(bytes) <= maxPayload);
    return fingerprint(await snapshot(db, bucket));
}

// Must hold the same dedicated coordinator session lock used by balanceOnce.
// Always resolve a single incomplete intent before considering a fresh move.
export async function maintenanceTick(coordinator, clients, windowId) {
    const { rows } = await coordinator.query('SELECT * FROM horizontal.owners ORDER BY bucket');
    assertSafe(rows.length === 4096 && rows.filter(row => row.state !== 'ready').length <= 1);
    const stores = new Map();
    for (const node of nodes) stores.set(node, await inventory(clients.get(node), windowId));
    let retry;
    for (const [bucket, row] of rows.entries()) {
        const epoch = Number(row.epoch);
        assertSafe(row.bucket === bucket && stores.has(row.node) &&
            Number.isSafeInteger(epoch) && epoch > 0 && epoch < Number.MAX_SAFE_INTEGER);
        const other = nodes.find(name => name !== row.node);
        const source = stores.get(row.node).slots.get(bucket);
        const target = stores.get(other).slots.get(bucket);
        if (source) assertSafe(Number(source.epoch) === epoch && Number.isSafeInteger(source.n) && source.n >= 0);
        if (row.state === 'ready') {
            assertSafe(source?.active === true && !target && row.destination == null && row.digest == null);
            row.n = source.n;
            continue;
        }
        assertSafe(row.destination === other && ['moving', 'verified', 'published'].includes(row.state));
        if (target) {
            assertSafe(Number(target.epoch) === epoch + 1 && (!target.active || row.state === 'published'));
            const digest = await boundedSnapshot(clients.get(other), bucket);
            if (row.state !== 'moving') assertSafe(hashPattern.test(row.digest) && digest === row.digest);
        }
        if (row.state === 'moving') assertSafe(source && (!target || !source.active) && row.digest == null);
        if (row.state === 'verified') assertSafe(target && !source?.active);
        if (row.state === 'published') assertSafe(target && !source);
        retry = row;
    }
    const plan = retry || nextMove(rows, nodes);
    if (!plan) return 'balanced';
    const { bucket, node, destination } = plan;
    const source = stores.get(node).slots.get(bucket);
    const target = stores.get(destination);
    if (source) await boundedSnapshot(clients.get(node), bucket);
    // A fully staged transfer can still be verified and published at capacity.
    if ((!target.slots.has(bucket) || !target.slots.get(bucket).n) &&
        target.size + maxPayload * 4 >= 400_000_000) return 'capacity-hold';
    await moveBucket(coordinator, clients, { ...plan, epoch: Number(plan.epoch) });
    return retry ? 'resumed' : 'moved';
}

export async function handleBalance(request, env, Client) {
    const reply = (status, result = '') => new Response(result, { status, headers: { 'cache-control': 'no-store' } });
    const origin = 'https://' + projects.primary + '.supabase.co';
    if (env('SUPABASE_URL') !== origin || env('TOKKO_BALANCE_ENABLED') !== '1') return reply(503);
    const url = new URL(request.url);
    if (![path, '/horizontal-balance'].includes(url.pathname) || url.search) return reply(404);
    const auth = authorized(request, env('TOKKO_BALANCE_KEY'));
    if (!auth) return reply(401);
    const sessions = [];
    const deadline = Date.now() + 50000;
    async function open(node) {
        const password = env('TOKKO_BALANCE_' + node.toUpperCase() + '_PASSWORD');
        const ca = env('TOKKO_BALANCE_CA');
        assertSafe(password?.length >= 32 && ca?.includes('BEGIN CERTIFICATE'));
        const client = new Client({
            host: 'db.' + projects[node] + '.supabase.co', port: 5432, database: 'postgres',
            user: 'tokko_horizontal_balance', password, ssl: { ca, rejectUnauthorized: true },
            connectionTimeoutMillis: 4500, query_timeout: 8500, statement_timeout: 7500,
            lock_timeout: 1500, idle_in_transaction_session_timeout: 20000
        });
        sessions.push(client);
        client.on('error', () => {});
        await client.connect();
        await client.query("SET TIME ZONE 'UTC'");
        return { query(sql, params) {
            assertSafe(Date.now() < deadline || sql === 'ROLLBACK');
            return client.query(sql, params);
        } };
    }
    try {
        const coordinator = await open('primary');
        const { locked } = await queryOne(coordinator,
            "SELECT pg_try_advisory_lock(hashtextextended('tokko.horizontal.balance',0)) locked");
        if (locked !== true) return reply(409);
        const { id } = await queryOne(coordinator, 'SELECT horizontal.take_balance_request($1,$2) id', auth);
        if (!id) return reply(409);
        const clients = new Map();
        for (const node of nodes) clients.set(node, await open(node));
        const result = await maintenanceTick(coordinator, clients, id);
        return reply(200, result);
    } catch {
        return reply(503);
    } finally {
        // Session close rolls back open transactions and releases the advisory lock.
        for (const client of sessions.reverse()) await client.end().catch(() => {});
    }
}
