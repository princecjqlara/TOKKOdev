import { configuration } from './placement.mjs';

const fail = () => { throw new Error('Database shard is unavailable or returned inconsistent data.'); };
const marker = /^@t1:([a-z][a-z0-9_]{0,11}):([A-Za-z0-9_-]{22})$/;

export function reference(value, kind) {
    const ref = kind === 'hours' ? value : value?._tokko;
    if (kind === 'hours' && typeof ref !== 'string') return null;
    if (kind === 'failure' && ref === undefined) return null;
    const match = typeof ref === 'string' && marker.exec(ref);
    if (!match) fail();
    return { node: match[1], token: match[2] };
}

export function pointer(node, token, kind, body) {
    const value = '@t1:' + node + ':' + token;
    return kind === 'hours' ? value : { kind: body.kind, _tokko: value };
}

export async function shardRpc(node, operation, args, send = fetch) {
    if (!['status', 'read', 'store', 'retire', 'verify', 'index_store', 'index_verify', 'search', 'profiles'].includes(operation)) fail();
    const headers = { apikey: node.key, 'Content-Type': 'application/json' };
    if (node.key.startsWith('eyJ')) headers.Authorization = 'Bearer ' + node.key;
    try {
        const result = await send('https://' + node.project + '.supabase.co/rest/v1/rpc/tokko_shard_' + operation, {
            method: 'POST', cache: 'no-store', redirect: 'error', headers, signal: AbortSignal.timeout(6000),
            body: JSON.stringify({ p_node: node.id, p_project: node.project, ...args })
        });
        if (result.ok) return await result.json();
    } catch { /* Never expose upstream bodies, URLs or credentials. */ }
    return fail();
}

// This function receives already authorized rows from the coordinator. No Page, PSID,
// campaign, shard host or access token can be supplied through a client-side routing hint.
export async function resolveRows(rows, page, campaign, nodes, rpc = shardRpc) {
    const kind = campaign ? 'failure' : 'hours';
    const field = campaign ? 'diagnostic' : 'best_contact_hours';
    const groups = new Map();
    const hydrated = rows.slice();
    rows.forEach((row, index) => {
        const ref = reference(row[field], kind);
        if (!ref) return;
        if (!page || !(campaign ? row.contact_id : row.id) || (row.page_id && row.page_id !== page)) fail();
        if (!groups.has(ref.node)) groups.set(ref.node, []);
        groups.get(ref.node).push({ index, token: ref.token });
    });
    const requests = [];
    for (const [id, entries] of groups) {
        const node = nodes.find(n => n.id === id);
        if (!node) fail();
        for (let i = 0; i < entries.length; i += 100) {
            const part = entries.slice(i, i + 100);
            requests.push(async () => {
                const tokens = [...new Set(part.map(e => e.token))];
                const result = await rpc(node, 'read', { p_page: page, p_campaign: campaign, p_tokens: tokens });
                if (!Array.isArray(result) || result.length !== tokens.length) fail();
                const values = new Map(result.map(item => [item.token, item]));
                for (const { index, token } of part) {
                    const row = rows[index];
                    const item = values.get(token);
                    if (!item || item.page_id !== page || item.campaign_id !== campaign ||
                        item.contact_id !== (campaign ? row.contact_id : row.id) ||
                        (campaign ? !item.body || item.body.kind !== row.diagnostic.kind || '_tokko' in item.body
                            : !Array.isArray(item.body))) fail();
                    hydrated[index] = { ...row, [field]: item.body };
                }
            });
        }
    }
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(requests.length, 4) }, async () => {
        while (next < requests.length) await requests[next++]();
    }));
    return hydrated;
}

export function serverShards(primaryProject) {
    return configuration(process.env.TOKKO_SHARDS, primaryProject);
}
