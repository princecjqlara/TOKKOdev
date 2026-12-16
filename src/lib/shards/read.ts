import deployment from '../../../config/deployment.json';
import { AccessError } from '../account-security';
import { reference, resolveRows, serverShards } from './transport.mjs';

/** Called only after membership and filters have been checked on the primary. */
export async function readShardDetails<T>(rows: T[], pageId: string, campaignId: string | null = null): Promise<T[]> {
    try {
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
