import deployment from '../../../config/deployment.json';
import { AccessError } from '../account-security';
import { reference, resolveRows, serverShards, shardRpc } from './transport.mjs';

type Profile = Record<string, unknown>;

async function profiles<T>(rows: T[], page: string): Promise<T[]> {
    if (!rows.some(row=>'profile_version' in (row as Profile))) return rows;
    const expected = new Map<string,Profile>();
    for (const row of rows as Profile[]) {
        if (row.profile_version == null) continue;
        if (typeof row.id!=='string' || typeof row.profile_version!=='string' ||
            (row.page_id && row.page_id!==page) || expected.has(row.id)) throw Error('Invalid profile locator');
        expected.set(row.id,row);
    }
    const ids=[...expected.keys()];
    const bodies=new Map<string,Profile>();
    // The primary query authorizes each ID and pins its immutable version.
    // Fetch only those versions directly, without opening a new FDW session.
    const store = ids.length ? serverShards(deployment.databaseProject).find(node => node.id === 'db2') : null;
    for (let start=0; start<ids.length; start+=500) {
        if (!store) throw Error('Missing profile store');
        const batch=ids.slice(start,start+500);
        const data=await shardRpc(store, 'profiles', {
            p_page: page, p_ids: batch, p_versions: batch.map(id => expected.get(id)!.profile_version)
        });
        if (!Array.isArray(data) || data.length!==batch.length) throw Error('Incomplete profiles');
        for (const {version,body} of data) {
            const row=expected.get(body?.id);
            if (!row || !batch.includes(body.id) || bodies.has(body.id) || row.profile_version!==version ||
                body.page_id!==page || (row.psid && row.psid!==body.psid) ||
                !(body.best_contact_hours===null || Array.isArray(body.best_contact_hours))) throw Error('Mismatched profile');
            bodies.set(body.id,body);
        }
    }
    return rows.map(raw=>{
        const row={...raw} as Profile;
        delete row.profile_version;
        delete row.profile_pending;
        const profile=bodies.get(row.id as string);
        if (profile) {
            // Only restore fields requested by the original authorized query.
            for (const key of ['profile_pic','best_contact_hours','best_contact_confidence','interaction_count']) {
                if (key in row) {
                    if (!(key in profile)) throw Error('Incomplete profile');
                    // Unflushed edits on the primary take precedence, including 0 and [].
                    row[key] ??= profile[key];
                }
            }
        }
        return row as T;
    });
}

/** Called only after membership and filters have been checked on the primary. */
export async function readShardDetails<T>(rows: T[], pageId: string, campaignId: string | null = null): Promise<T[]> {
    try {
        if (!campaignId) rows=await profiles(rows,pageId.toLowerCase());
        const field = campaignId ? 'diagnostic' : 'best_contact_hours';
        if (!rows.some(row => reference((row as Record<string, unknown>)[field], campaignId ? 'failure' : 'hours'))) {
            return rows;
        }
        return await resolveRows(rows, pageId.toLowerCase(), campaignId?.toLowerCase() ?? null,
            serverShards(deployment.databaseProject));
    } catch {
        throw new AccessError(503, 'Some contact details are temporarily unavailable. Please retry.');
    }
}
