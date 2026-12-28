import { createHmac, timingSafeEqual } from 'node:crypto';
import { twoStoreTargets } from '../../../scripts/horizontal/placement.mjs';
import { moveBucket, relations, snapshot, fingerprint } from '../../../scripts/horizontal/move.mjs';

const projects = { primary: 'ucirfbweulbvjxmvtiox', db2: 'loqtapnuzakkpadpdpqn' };
const path = '/functions/v1/horizontal-balance';
const assertSafe = ok => { if (!ok) throw Error('Unsafe maintenance state'); };
const hashPattern = /^[0-9a-f]{64}$/;
const nodes = Object.keys(projects);
const maxPayload = 4 * 1024 * 1024;
const maxMoves = 32;
const transferBudget = 8 * 1024 * 1024;
const minimumStartMs = 12_000;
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
    const { size, clear, gated } = await queryOne(db, `
        SELECT pg_database_size(current_database()) size,
            EXISTS(SELECT FROM horizontal.campaign_gates) AS gated,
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
                OR NOT horizontal.balance_policy_ready(('horizontal.'||r)::regclass)) AS clear`,
        [windowId, [...relations, 'buckets', 'campaign_gates', 'queue_leases', 'receipt_outbox']]);
    assertSafe(clear === true && typeof gated === 'boolean' && Number.isSafeInteger(Number(size)) && Number(size) > 0);
    const { rows } = await db.query(`WITH audience AS (
        SELECT c.bucket,count(*)::int queued FROM horizontal.contacts c
        JOIN horizontal.campaign_recipients r ON r.contact_id=c.id
        WHERE r.status='pending' GROUP BY c.bucket
    ) SELECT b.bucket,b.active,b.epoch,count(c.id)::int n,coalesce(a.queued,0) queued
        FROM horizontal.buckets b LEFT JOIN horizontal.contacts c USING(bucket)
        LEFT JOIN audience a ON a.bucket=b.bucket GROUP BY b.bucket,a.queued`);
    assertSafe(rows.length <= 4096 && new Set(rows.map(r => r.bucket)).size === rows.length &&
        rows.every(r => Number.isInteger(r.bucket) && r.bucket >= 0 && r.bucket < 4096 &&
            typeof r.active === 'boolean' && Number.isSafeInteger(r.n) && r.n >= 0 &&
            Number.isSafeInteger(r.queued) && r.queued >= 0 && (r.n > 0 || r.queued === 0)));
    return { gated, slots: new Map(rows.map(row => [row.bucket, row])) };
}

async function boundedSize(db, bucket) {
    // Measure the actual serialized rows in Postgres before loading a snapshot
    // into the edge isolate. Include brackets and separators conservatively.
    const parts = relations.map(name => {
        const filter = name === 'contacts' ? 'bucket=$1' :
            'contact_id IN (SELECT id FROM horizontal.contacts WHERE bucket=$1)';
        return '(SELECT 2+coalesce(sum(octet_length(to_jsonb(t)::text)+2),0) FROM horizontal.' + name + ' t WHERE ' + filter + ')';
    });
    const { bytes } = await queryOne(db, 'SELECT ' + parts.join('+') + ' bytes', [bucket]);
    assertSafe(Number.isSafeInteger(Number(bytes)) && Number(bytes) > 0 && Number(bytes) <= maxPayload);
    return Number(bytes);
}

// Keep window edits blocked until these dedicated sessions disconnect.
// Recheck existence after taking the lock. A request issued before an
// operator closed a window must never authorize a subsequent window.
async function pinWindow(db, windowId) {
    const { locked } = await queryOne(db,
        "SELECT pg_try_advisory_lock_shared(hashtextextended('tokko.horizontal.writers',0)) locked");
    assertSafe(locked === true);
    const { pinned } = await queryOne(db, `SELECT set_config('tokko.balance_window',window_id::text,false) pinned
        FROM horizontal.balance_window WHERE window_id=$1 AND run_until>clock_timestamp()`, [windowId]);
    assertSafe(pinned === windowId);
    const { authorized } = await queryOne(db, 'SELECT horizontal.require_balance_window() authorized');
    assertSafe(authorized === true);
}

async function ready(coordinator, windowId) {
    const { ready } = await queryOne(coordinator, `SELECT horizontal.balance_ready($1)
        AND horizontal.balance_policy_ready('horizontal.owners') ready`, [windowId]);
    assertSafe(ready === true);
}

// Independent delivery gates may veto a central claim. An owner change
// cannot silently discard that veto or an existing cooldown.
async function verifyGates(clients, holder, bucket) {
    const { rows } = await clients.get(holder).query(`SELECT DISTINCT r.campaign_id
        FROM horizontal.contacts c JOIN horizontal.campaign_recipients r ON r.contact_id=c.id
        WHERE c.bucket=$1`, [bucket]);
    if (!rows.length) return;
    const campaigns = rows.map(r => r.campaign_id);
    const [primary, db2] = await Promise.all(nodes.map(node => queryOne(clients.get(node), `
        SELECT coalesce(jsonb_agg(to_jsonb(g) ORDER BY g.campaign_id),'[]')::text AS controls
        FROM horizontal.campaign_gates g WHERE g.campaign_id=ANY($1::uuid[])`, [campaigns])));
    assertSafe(typeof primary.controls === 'string' && primary.controls === db2.controls);
}

// Must hold the same dedicated coordinator session lock used by balanceOnce.
// Always resolve a single incomplete intent before considering a fresh move.
export async function maintenanceTick(coordinator, clients, windowId, deadline = Date.now() + 50_000) {
    assertSafe(Number.isFinite(deadline));
    if (deadline - Date.now() < minimumStartMs) return 'deadline';
    await Promise.all([coordinator, ...nodes.map(node => clients.get(node))].map(db => pinWindow(db, windowId)));
    await ready(coordinator, windowId);
    const { rows } = await coordinator.query('SELECT * FROM horizontal.owners ORDER BY bucket');
    assertSafe(rows.length === 4096 && rows.filter(row => row.state !== 'ready').length <= 1);
    const stores = new Map(await Promise.all(nodes.map(async node => [node, await inventory(clients.get(node), windowId)])));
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
            row.queued = source.queued;
            continue;
        }
        assertSafe(row.destination === other && ['moving', 'verified', 'published'].includes(row.state));
        if (target) {
            assertSafe(Number(target.epoch) === epoch + 1 && (!target.active || row.state === 'published'));
            await boundedSize(clients.get(other), bucket);
            if (row.state !== 'moving') assertSafe(hashPattern.test(row.digest) &&
                fingerprint(await snapshot(clients.get(other), bucket)) === row.digest);
        }
        if (row.state === 'moving') assertSafe(source && (!target || !source.active) && row.digest == null);
        if (row.state === 'verified') assertSafe(target && !source?.active);
        if (row.state === 'published') assertSafe(target && !source);
        retry = row;
    }
    let plans;
    if (retry) {
        // Finish recovery on its own. A new inventory on the next invocation
        // is required because the previous source may no longer exist.
        plans = [retry];
    } else {
        const { db2_buckets } = await queryOne(coordinator,
            'SELECT db2_buckets FROM horizontal.balance_window WHERE window_id=$1', [windowId]);
        const targets = twoStoreTargets(rows, db2_buckets);
        const pending = rows.map(row => ({ ...row, destination: targets.has(row.bucket) ? 'db2' : 'primary' }))
            .filter(row => row.node !== row.destination);
        if (!pending.length) return 'balanced';
        // A later maintenance window can have different load counts. Avoid
        // reshuffling thousands of stable contacts for a tiny improvement.
        const gap = field => Math.abs(rows.reduce((s, r) => s + (r.node === 'db2' ? r[field] : -r[field]), 0));
        const close = field => gap(field) <= Math.max(...rows.map(r => r[field]));
        if (db2_buckets == null && stores.get('db2').slots.size === 2048 && close('n') && close('queued'))
            return 'balanced';
        // Each planned bucket appears once. Retain a single in-flight intent
        // so a new invocation can recover at any crash boundary.
        const larger = stores.get('primary').slots.size >= 2048 ? 'primary' : 'db2';
        plans = pending.sort((a,b) => Number(b.node === larger) - Number(a.node === larger) ||
            b.n - a.n || a.bucket - b.bucket).slice(0, maxMoves);
    }
    let moved = 0, bytes = 0, reserve = minimumStartMs;
    for (const plan of plans) {
        const started = Date.now();
        if (deadline - started < reserve) return moved ? 'moved' : 'deadline';
        const { bucket, node, destination } = plan;
        const source = stores.get(node).slots.get(bucket);
        const staged = stores.get(destination).slots.get(bucket);
        const payload = source ? await boundedSize(clients.get(node), bucket) : 0;
        if (bytes + payload > transferBudget) break;
        if (!staged || (staged.n === 0 && source?.n)) {
            const { size } = await queryOne(clients.get(destination),
                'SELECT pg_database_size(current_database()) size');
            assertSafe(Number.isSafeInteger(Number(size)) && Number(size) > 0);
            if (Number(size) + maxPayload * 4 >= 400_000_000) return 'capacity-hold';
        }
        if (nodes.some(n => stores.get(n).gated)) await verifyGates(clients, source ? node : destination, bucket);
        await ready(coordinator, windowId);
        if (deadline - Date.now() < reserve) return moved ? 'moved' : 'deadline';
        await moveBucket(coordinator, clients, { ...plan, epoch: Number(plan.epoch) });
        moved++;
        bytes += payload;
        reserve = Math.max(reserve, Math.ceil((Date.now() - started) * 1.5));
    }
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
        assertSafe(deadline - Date.now() > 4500);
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
            const remaining = deadline - Date.now();
            assertSafe(remaining > 0 || sql === 'ROLLBACK');
            return client.query({ text: sql, values: params,
                query_timeout: sql === 'ROLLBACK' ? 1500 : Math.min(8500, remaining) });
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
        const result = await maintenanceTick(coordinator, clients, id, deadline);
        return reply(200, result);
    } catch {
        return reply(503);
    } finally {
        // Session close rolls back open transactions and releases the advisory lock.
        for (const client of sessions.reverse()) await client.end().catch(() => {});
    }
}
