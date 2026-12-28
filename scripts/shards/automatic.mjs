import { collect, fingerprint, refreshPlacement, register, step } from './worker.mjs';
import { indexStep } from './directory.mjs';
import { shardRpc } from '../../src/lib/shards/transport.mjs';

export const triggerMB = 350;

// The token belongs only on the operator host. A DNS error alone is never
// evidence that a project is paused. Never create, reset or replace a store.
export async function resumePaused(project, token, send = fetch) {
    if (!token) return 'management-access-required';
    if (!/^[a-z0-9]{20}$/.test(project)) throw Error('Invalid project');
    const url = 'https://api.supabase.com/v1/projects/' + project;
    const options = { headers: { Authorization: 'Bearer ' + token }, redirect: 'error',
        cache: 'no-store', signal: AbortSignal.timeout(12000) };
    const response = await send(url, options);
    if (!response.ok) return 'management-access-failed';
    const info = await response.json();
    if ((info.ref ?? info.id) !== project || (info.id && info.id !== project)) throw Error('Invalid project binding');
    if (info.status !== 'INACTIVE') return info.status === 'RESTORING' ? 'restoring' : 'store-unavailable';
    const restore = await send(url + '/restore', { ...options, method: 'POST' });
    return restore.ok ? 'restore-requested' : 'restore-failed';
}

// Only the explicit two-node layout is eligible. Preserve a manual drain,
// restore, growth-only setup or operator change to the registered layout.
export function decide(state, primary, stores) {
    const store = stores[0];
    if (stores.length !== 1 || store.id !== 'db2' || store.state === 'drain' ||
        !state.bound || !state.installed || !Number.isFinite(primary.usedMB)) return { status: 'check-layout' };
    const nodes = [{ ...primary, state: 'drain' }, { ...store, state: 'active' }];
    const initial = state.mode === 'disabled' && !state.layout;
    const directory = state.mode === 'directory' && state.layout === fingerprint(nodes, 'directory');
    if (!initial && !directory && (state.mode !== 'balance' || state.layout !== fingerprint(nodes, 'balance'))) {
        return { status: 'manual-layout' };
    }
    if (initial && primary.usedMB < triggerMB) return { status: 'below-threshold' };
    return { status: 'check-store', initial, directory, nodes };
}

export async function automatic(db, primary, stores, { ready, token, rpc = shardRpc, restore = resumePaused,
    cycles = 40, deadline = Date.now() + 240000 } = {}) {
    const state = (await db.query(`SELECT mode,layout,pg_database_size(current_database())::float8 AS bytes,
        EXISTS(SELECT FROM app_private.schema_migrations WHERE version='20261216_002') AS installed,
        (SELECT count(*)=1 AND bool_and(node=$1 AND project=$2) FROM app_private.shard_registry) AS bound
        FROM app_private.shard_progress`, [stores[0]?.id,stores[0]?.project])).rows[0];
    primary = { ...primary, healthy: true, usedMB: state.bytes/1e6 };
    const result = { primaryMB: primary.usedMB, triggerMB };
    const plan = decide(state, primary, stores);
    if (!plan.nodes) return { ...result, status: plan.status };
    const [source, store] = plan.nodes;
    const health = async () => {
        const meta = await rpc(store, 'status', {});
        if (meta?.version !== 1 || !Number.isSafeInteger(meta.usedBytes) || meta.usedBytes <= 0) {
            throw Error('Invalid store response');
        }
        store.usedMB = meta.usedBytes/1e6;
        store.healthy = true;
    };
    try { await health(); }
    catch { return { ...result, status: await restore(store.project,token) }; }
    if (!plan.initial) {
        result.collected = 0;
        for (let i=0; i<8; i++) {
            const count = await collect(db, plan.nodes, rpc);
            result.collected += count;
            if (count < 100) break;
            if (i===7 || Date.now()>=deadline) return { ...result, status: 'in-progress' };
        }
    }
    const full = () => source.usedMB >= primary.limitMB * 0.95 || store.usedMB >= store.limitMB * 0.84;
    if (full()) return { ...result, status: 'capacity-hold' };
    // Only a derived, discardable search index is allowed until deployed
    // readers are verified. No contact/failure pointers in directory mode.
    if (ready !== primary.project) {
        if (plan.initial) await register(db, plan.nodes, 'directory', { expectedLayout: state.layout });
        if (!plan.initial && !plan.directory) return { ...result, status: 'verify-deployed-readers' };
        await refreshPlacement(db, plan.nodes, 'directory');
        result.indexed = 0;
        for (let i=0; i<cycles && Date.now()<deadline; i++) {
            if (i && i%4===0) {
                source.usedMB = (await db.query('SELECT pg_database_size(current_database())::float8 AS bytes')).rows[0].bytes/1e6;
                await health();
                if (full()) return { ...result, status: 'capacity-hold' };
            }
            const index = await indexStep(db, plan.nodes, 'directory', rpc, 16);
            result.indexed += index.indexed;
            if (index.idle) break;
        }
        return { ...result, status: 'directory-only' };
    }
    if (plan.initial || plan.directory) await register(db, plan.nodes, 'balance', { expectedLayout: state.layout });
    Object.assign(result, { moved: 0, scanned: 0, indexed: 0 });
    for (let i=0; i<cycles && Date.now()<deadline; i++) {
        if (i && i%5===0) {
            source.usedMB = (await db.query('SELECT pg_database_size(current_database())::float8 AS bytes')).rows[0].bytes/1e6;
            await health();
            if (full()) return { ...result, status: 'capacity-hold' };
        }
        const batch = await step(db, plan.nodes, 'balance', rpc, 100);
        result.scanned += batch.scanned;
        result.moved += batch.moved;
        // Bound projection traffic separately from authoritative transfers.
        if (i === 0 || (batch.idle && result.indexed < 32)) {
            const index = await indexStep(db, plan.nodes, 'balance', rpc, 8);
            result.indexed += index.indexed;
            if (batch.idle && index.idle) return { ...result, status: 'idle' };
        }
        if (batch.idle && result.indexed >= 32) break;
    }
    return { ...result, status: 'in-progress' };
}
