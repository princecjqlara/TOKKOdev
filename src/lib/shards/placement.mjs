import { createHash } from 'node:crypto';

export const PRIMARY = 'primary';
const shardName = /^[a-z][a-z0-9_]{0,11}$/;
const projectName = /^[a-z0-9]{20}$/;
const invalid = () => { throw new Error('Invalid database shard configuration.'); };

// The deployment manifest binds the coordinator. No URL or token is accepted from a request.
/** @returns {Array<{id: string, project: string, key: string, state: 'active'|'standby'|'drain', limitMB: number}>} */
export function configuration(raw, primaryProject) {
    if (!projectName.test(primaryProject)) invalid();
    if (!raw) return [];
    let nodes;
    try { nodes = JSON.parse(raw); } catch { invalid(); }
    if (!Array.isArray(nodes)) invalid();
    const names = new Set([PRIMARY]);
    const projects = new Set([primaryProject]);
    return nodes.map(node => {
        if (!node || typeof node.id !== 'string' || !shardName.test(node.id) || names.has(node.id)
            || typeof node.project !== 'string' || !projectName.test(node.project) || projects.has(node.project)
            || typeof node.key !== 'string' || !/^(?:sb_secret_|eyJ)[a-zA-Z0-9_.-]{20,}$/.test(node.key)
            || !Number.isSafeInteger(node.limitMB) || node.limitMB <= 0 || node.limitMB > 100000000
            || !['active', 'drain', 'standby'].includes(node.state)) invalid();
        names.add(node.id);
        projects.add(node.project);
        return { id: node.id, project: node.project, key: node.key, limitMB: node.limitMB, state: node.state };
    });
}

export function bucket(page, psid) {
    if (!page || typeof psid !== 'string') throw new Error('Missing routing identity.');
    // Keep the exact 256-way assignment used in the original sizing simulation.
    return createHash('md5').update(page.toLowerCase() + ':' + psid).digest()[0];
}

export function placementKey(page, psid, split) {
    return page.toLowerCase() + ':' + (split ? bucket(page, psid) : 'all');
}

// Weighted rendezvous hashing. Adding one node changes only keys won by that node.
// Never include live utilization in the hash. A moving score would reshuffle busy keys.
export function winner(key, nodes) {
    let score = Infinity;
    let selected;
    for (const node of nodes) {
        if (node.state !== 'active') continue;
        if (!(node.limitMB > 0) || !Number.isFinite(node.limitMB)) invalid();
        const hash = createHash('sha256').update(key + '/' + node.id).digest().readUIntBE(0, 6);
        const cost = -Math.log((hash + 1) / (2 ** 48 + 1)) / node.limitMB;
        if (cost < score || (cost === score && node.id < selected)) {
            score = cost;
            selected = node.id;
        }
    }
    if (!selected) throw new Error('No active database.');
    return selected;
}

export function destination({ current, preferred, mode, isNew, nodes }) {
    if (mode === 'restore') return PRIMARY;
    if (!['growth', 'balance'].includes(mode)) invalid();
    if (mode === 'growth' && (!isNew || current !== PRIMARY)) return current;
    const source = nodes.find(n => n.id === current);
    if (!source) throw new Error('Unregistered database.');
    // A transient outage never triggers redistribution or writes to a fallback database.
    if (!source.healthy) return current;
    const canReceive = n => n.healthy && n.state === 'active' && n.usedMB < n.limitMB * 0.85;
    const target = nodes.find(n => n.id === preferred);
    if (!target) invalid();
    if (target.id !== current && canReceive(target)) return preferred;
    return current;
}
