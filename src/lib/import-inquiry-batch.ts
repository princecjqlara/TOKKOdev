import { databaseRequest } from './database-request';
import type { InquiryEvent } from './inquiry-insights';
import type { getSupabaseAdmin } from './supabase';

// One queue per import invocation and Page. The importer awaits each caller's
// receipt before assigning tags or starting the next ten conversations.
export function createImportInquiryWriter(db: ReturnType<typeof getSupabaseAdmin>, page: string) {
    type Entry = { contact: string; events: InquiryEvent[]; resolve: () => void; reject: (error: unknown) => void };
    let pending: Entry[] = [];
    async function flush() {
        const entries = pending;
        pending = [];
        for (let offset = 0; offset < entries.length; offset += 10) {
            const batch = entries.slice(offset, offset + 10);
            try {
                const { data, error } = await databaseRequest(db.rpc('record_saved_inquiry_batch', {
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
