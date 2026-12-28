import { createHash } from 'node:crypto';

const batchSize = 500;
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const nodeId = value => typeof value === 'string' && /^[a-z][a-z0-9_]{0,11}$/.test(value);
const fail = () => { throw new Error('Contact owner unavailable or inconsistent.'); };

// Separate from the legacy directory's 8-bit bucket. Only the coordinator
// decides which node owns this bucket and which epoch can accept writes.
export function horizontalBucket(page, psid) {
    if (typeof page !== 'string' || !uuid(page.toLowerCase()) ||
        typeof psid !== 'string' || !psid.trim() || psid.includes('\0')) fail();
    return createHash('md5').update(page.toLowerCase() + ':' + psid).digest().readUInt16BE() >>> 4;
}

async function request(fn, ...args) {
    try { return await fn(...args); }
    catch { fail(); } // Never forward upstream errors containing rows or credentials.
}

async function fanOut(groups, run) {
    const entries = [...groups];
    for (let i = 0; i < entries.length; i += 4) {
        // Let sibling writes settle before returning an error to a retrying caller.
        const outcomes = await Promise.allSettled(entries.slice(i, i + 4).map(run));
        if (outcomes.some(item => item.status === 'rejected')) fail();
    }
}

// Date.parse alone drops PostgreSQL's sub-millisecond tie breakers.
function timestamp(value) {
    if (value === null) return null;
    const match = typeof value === 'string' &&
        /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.(\d{1,6}))?(?:Z|[+-]\d\d:\d\d)$/.exec(value);
    if (!match || !Number.isFinite(Date.parse(value))) fail();
    return BigInt(Date.parse(value)) * 1000n + BigInt((match[1] || '').padEnd(6, '0').slice(3));
}

function order(a, b) {
    if (a.time === b.time) return a.row.id < b.row.id ? -1 : a.row.id === b.row.id ? 0 : 1;
    if (a.time === null) return 1;
    if (b.time === null) return -1;
    return a.time > b.time ? -1 : 1;
}

/**
 * Server only. Bind once to a verified membership row {page_id}, never to
 * client routing hints. Inject request-scoped adapters that reject on error.
 *
 * stores(page) -> unique current node IDs. Fence coordinator layout changes
 * between calls, including bucket moves between two already active nodes.
 * resolve(page, psids) -> [{psid, bucket, node, epoch}] (positive epochs).
 * upsert(node, page, rows) -> contacts. Each input carries page_id, bucket
 * and epoch. The store must atomically check its write fence and upsert by
 * (page_id, psid), assigning IDs itself. A retry may follow partial success
 * on other nodes.
 * byIds(node, page, ids) -> matching contacts only.
 * list(node, page, {limit, search}) -> {rows, count} for that Page/search,
 * ordered last_interaction_at DESC NULLS LAST, id ASC, before global offset.
 *
 * All store responses include id, page_id, psid, bucket and epoch on each
 * contact. UUIDs are canonical lowercase. Return only contact fields to callers.
 */
export function horizontalContacts(authorizedPage, adapters) {
    const page = authorizedPage?.page_id;
    if (!uuid(page)) throw new Error('Authorized Page required.');

    async function stores() {
        const nodes = await request(adapters.stores, page);
        if (!Array.isArray(nodes) || !nodes.length || !nodes.every(nodeId) || new Set(nodes).size !== nodes.length) fail();
        return [...nodes].sort();
    }

    async function resolve(psids) {
        const owners = new Map();
        const buckets = new Map();
        for (let i = 0; i < psids.length; i += batchSize) {
            const batch = psids.slice(i, i + batchSize);
            const routes = await request(adapters.resolve, page, batch);
            const pending = new Set(batch);
            if (!Array.isArray(routes) || routes.length !== batch.length) fail();
            for (const route of routes) {
                if (!pending.delete(route?.psid) || ('page_id' in route && route.page_id !== page) ||
                    route.bucket !== horizontalBucket(page, route.psid) ||
                    !nodeId(route.node) || !Number.isSafeInteger(route.epoch) || route.epoch < 1) fail();
                const previous = buckets.get(route.bucket);
                if (previous && (previous.node !== route.node || previous.epoch !== route.epoch)) fail();
                buckets.set(route.bucket, route);
                owners.set(route.psid, route);
            }
        }
        return owners;
    }

    function results(nodes) {
        const byId = new Map();
        const byPsid = new Map();
        function add(node, row) {
            if (row?.page_id !== page || 'node' in row || !uuid(row.id) || byId.has(row.id) || byPsid.has(row.psid) ||
                row.bucket !== horizontalBucket(page, row.psid)) fail();
            const { bucket, epoch, ...contact } = row;
            byId.set(row.id, contact);
            byPsid.set(row.psid, { node, epoch, contact });
            return contact;
        }
        async function verify() {
            const owners = await resolve([...byPsid.keys()]);
            for (const [psid, entry] of byPsid) {
                const owner = owners.get(psid);
                if (entry.node !== owner.node || entry.epoch !== owner.epoch) fail();
            }
            if (nodes.join() !== (await stores()).join()) fail();
        }
        return { add, verify, byId, byPsid };
    }

    async function upsert(rows) {
        if (!Array.isArray(rows)) fail();
        if (!rows.length) return [];
        const inputs = new Map();
        for (const row of rows) {
            horizontalBucket(page, row?.psid);
            if (inputs.has(row.psid) || ('page_id' in row && row.page_id !== page) ||
                'node' in row || 'bucket' in row || 'epoch' in row || 'id' in row ||
                'profile_version' in row || 'profile_pending' in row || 'created_at' in row) fail();
            inputs.set(row.psid, { ...row, page_id: page });
        }
        const owners = await resolve([...inputs.keys()]);
        const nodes = await stores();
        const groups = new Map();
        for (const row of inputs.values()) {
            const { node, bucket, epoch } = owners.get(row.psid);
            if (!nodes.includes(node)) fail();
            if (!groups.has(node)) groups.set(node, []);
            groups.get(node).push({ ...row, bucket, epoch });
        }
        const output = results(nodes);
        await fanOut(groups, async ([node, group]) => {
            for (let i = 0; i < group.length; i += batchSize) {
                const batch = group.slice(i, i + batchSize);
                const pending = new Set(batch.map(row => row.psid));
                const saved = await request(adapters.upsert, node, page, batch);
                if (!Array.isArray(saved) || saved.length !== batch.length) fail();
                for (const row of saved) {
                    if (!pending.delete(row?.psid) || row.epoch !== owners.get(row.psid).epoch) fail();
                    output.add(node, row);
                }
            }
        });
        await output.verify();
        return [...inputs.keys()].map(psid => output.byPsid.get(psid).contact);
    }

    async function byIds(ids) {
        if (!Array.isArray(ids) || !ids.every(uuid) || new Set(ids).size !== ids.length) fail();
        if (!ids.length) return [];
        const nodes = await stores();
        const output = results(nodes);
        await fanOut(nodes, async node => {
            for (let i = 0; i < ids.length; i += batchSize) {
                const batch = ids.slice(i, i + batchSize);
                const expected = new Set(batch);
                const found = await request(adapters.byIds, node, page, batch);
                if (!Array.isArray(found) || found.length > batch.length) fail();
                for (const row of found) {
                    if (!expected.has(row?.id)) fail();
                    output.add(node, row);
                }
            }
        });
        if (output.byId.size !== ids.length) fail();
        await output.verify();
        return ids.map(id => output.byId.get(id));
    }

    async function list({ offset = 0, size = 25, search = '' } = {}) {
        const limit = offset + size;
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(size) || size < 1 ||
            size > batchSize || limit > 1000 || typeof search !== 'string' || search.length > 120) fail();
        const nodes = await stores();
        const output = results(nodes);
        const items = [];
        let count = 0;
        await fanOut(nodes, async node => {
            const result = await request(adapters.list, node, page, { limit, search });
            if (!Number.isSafeInteger(result?.count) || result.count < 0 || !Array.isArray(result.rows) ||
                result.rows.length !== Math.min(limit, result.count)) fail();
            count += result.count;
            if (!Number.isSafeInteger(count)) fail();
            let previous;
            for (const row of result.rows) {
                const item = { row: output.add(node, row), time: timestamp(row.last_interaction_at) };
                if (previous && order(previous, item) >= 0) fail();
                previous = item;
                items.push(item);
            }
        });
        await output.verify();
        return { data: items.sort(order).slice(offset, limit).map(item => item.row), count };
    }

    return { upsert, byIds, list };
}
