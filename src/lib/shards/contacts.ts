import type { getSupabaseAdmin } from '../supabase';
import { databaseRequest } from '../database-request';
import { searchDirectory } from './search.mjs';
import { serverShards } from './transport.mjs';
import deployment from '../../../config/deployment.json';

type Db = ReturnType<typeof getSupabaseAdmin>;

// The directory is optional. This method runs only after the normal membership
// check, and reads the Page again after the remote query to fence concurrent updates.
export async function indexedContacts(db: Db, page: string, search: string, offset: number, size: number) {
    // The legacy directory stops receiving invalidations after cutover.
    // Even a successful empty result can hide contacts from either owner.
    if (process.env.TOKKO_HORIZONTAL_OWNERS === '1') return null;
    if (!process.env.TOKKO_SHARDS || offset < 0 || size > 100 || offset + size > 1000) return null;
    try {
        const nodes = serverShards(deployment.databaseProject);
        if (!nodes.some(node => node.state === 'active')) return null;
        const manifest = () => databaseRequest(db.rpc('tokko_shard_directory', { p_page: page }));
        const before = await manifest();
        if (before.error || !before.data) return null;
        const match = await searchDirectory(before.data, nodes, page, search, offset, size);
        if (!match) return null;
        const rows = match.ids.length ? await databaseRequest(db.from('contacts').select('*')
            .eq('page_id', page).in('id', match.ids)) : { data: [], error: null };
        if (rows.error || !rows.data || rows.data.length !== match.ids.length) return null;
        const after = await manifest();
        if (after.error || JSON.stringify(before.data) !== JSON.stringify(after.data)) return null;
        const byId = new Map(rows.data.map(row => [row.id, row]));
        if (!match.ids.every(id => byId.has(id))) return null;
        return { data: match.ids.map(id => byId.get(id)!), count: match.count, error: null };
    } catch {
        // Only this derived index can degrade to a complete primary query.
        // Authoritative contact details are still resolved by readShardDetails.
        return null;
    }
}
