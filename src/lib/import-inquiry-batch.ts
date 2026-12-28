import { databaseRequest } from './database-request';
import { upsertHorizontalChildren } from './shards/child-write';
import { setImmediate } from 'node:timers';
import type { InquiryEvent } from './inquiry-insights';
import type { getSupabaseAdmin } from './supabase';

// A single transport request can include four ten-contact SQL batches.
// Bound busy conversations separately to limit the transaction duration.
export const INQUIRY_GROUP_LIMIT = 40;
const MAX_BATCH_EVENTS = 800;

type TagRow = { contact_id: string; tag_id: string };

/** Save the stage tags produced by one import group in one idempotent upsert. */
export function createImportTagWriter(db: ReturnType<typeof getSupabaseAdmin>) {
    type Assignment = { rows: TagRow[]; resolve: () => void; reject: (error: unknown) => void };
    let pending: Assignment[] = [];
    async function write(group: Assignment[]) {
        try {
            const rows = group.flatMap(item => item.rows);
            const result = process.env.TOKKO_HORIZONTAL_OWNERS === '1'
                ? await upsertHorizontalChildren(db, 'contact_tags', rows)
                : await databaseRequest(db.from('contact_tags').upsert(rows, {
                    onConflict: 'contact_id,tag_id', ignoreDuplicates: true
                }));
            if (result.error) {
                // An individual deleted contact or tag must not reject the other contacts.
                // Never multiply requests during timeouts or database overload.
                if (group.length > 1 && result.error.code?.startsWith('23')) {
                    const half = Math.ceil(group.length / 2);
                    await write(group.slice(0, half));
                    await write(group.slice(half));
                    return;
                }
                throw result.error;
            }
            group.forEach(item => item.resolve());
        } catch (error) { group.forEach(item => item.reject(error)); }
    }
    async function flush() {
        const entries = pending;
        pending = [];
        for (let i = 0; i < entries.length; i += INQUIRY_GROUP_LIMIT) {
            await write(entries.slice(i, i + INQUIRY_GROUP_LIMIT));
        }
    }
    return (rows: TagRow[]) => new Promise<void>((resolve, reject) => {
        if (!pending.length) setImmediate(flush);
        pending.push({ rows, resolve, reject });
    });
}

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
