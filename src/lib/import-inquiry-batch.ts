import { databaseRequest } from './database-request';
import type { InquiryEvent } from './inquiry-insights';
import type { getSupabaseAdmin } from './supabase';

// A single transport request can include four ten-contact SQL batches.
// Bound busy conversations separately to limit the transaction duration.
export const INQUIRY_GROUP_LIMIT = 40;
const MAX_BATCH_EVENTS = 800;

// One queue per import invocation and Page. Each caller receives its own outcome.
export function createImportInquiryWriter(db: ReturnType<typeof getSupabaseAdmin>, page: string) {
    type Entry = { contact: string; events: InquiryEvent[]; resolve: () => void; reject: (error: unknown) => void };
    let pending: Entry[] = [];
    async function flush() {
        const entries = pending;
        pending = [];
        for (let offset = 0; offset < entries.length;) {
            let end = offset;
            let eventsInBatch = 0;
            while (end < entries.length && end - offset < INQUIRY_GROUP_LIMIT) {
                const count = entries[end].events.length;
                if (end > offset && eventsInBatch + count > MAX_BATCH_EVENTS) break;
                eventsInBatch += count;
                end++;
            }
            const batch = entries.slice(offset, end);
            offset = end;
            try {
                const { data, error } = await databaseRequest(db.rpc('tokko_import_inquiry_groups', {
                    p_page: page, p_groups: batch.map(({ contact, events }) => ({ contact, events }))
                }));
                if (error) throw error;
                if (!Array.isArray(data) || data.length !== batch.length) throw new Error('Incomplete inquiry batch receipt');
                batch.forEach((entry, i) => {
                    if (data[i] === true) entry.resolve();
                    else entry.reject(new Error('Could not save inquiry group'));
                });
            } catch (error) {
                for (const entry of batch) entry.reject(error);
            }
        }
    }
    return (contact: string, events: InquiryEvent[]) => new Promise<void>((resolve, reject) => {
        if (!pending.length) setImmediate(flush);
        pending.push({ contact, events, resolve, reject });
    });
}
