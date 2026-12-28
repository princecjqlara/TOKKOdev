import { AccessError } from '../account-security';
import { databaseRequest } from '../database-request';
import type { getSupabaseAdmin } from '../supabase';

type Db = ReturnType<typeof getSupabaseAdmin>;
type ContactWrite = { page_id: string; psid: string } & Record<string, unknown>;
type Contact = { id: string; page_id: string; psid: string; name: string | null; profile_pic: string | null };

/** The caller must have authorized the Page. Never retry an ambiguous owner write on the legacy table. */
export async function upsertHorizontalContacts(db: Db, pageId: string, rows: ContactWrite[]): Promise<Contact[]> {
    const page = pageId.toLowerCase();
    const pending = new Set<string>();
    for (const row of rows) {
        if (row.page_id.toLowerCase() !== page || typeof row.psid !== 'string' || !row.psid.trim() ||
            pending.has(row.psid) || 'id' in row) throw new Error('Invalid contact write scope.');
        pending.add(row.psid);
    }
    if (!rows.length) return [];

    const { data, error } = await databaseRequest(db.rpc('tokko_horizontal_upsert_contacts', {
        p_page: page,
        p_rows: rows,
        p_ignore_duplicates: false
    }));
    if (error || !Array.isArray(data) || data.length !== rows.length) {
        throw new AccessError(503, 'Could not confirm all contact writes. Please retry.');
    }

    const ids = new Set<string>();
    for (const contact of data) {
        if (contact?.page_id !== page || !pending.delete(contact.psid) ||
            typeof contact.id !== 'string' || !contact.id.trim() || ids.has(contact.id) ||
            (contact.name !== null && typeof contact.name !== 'string') ||
            (contact.profile_pic !== null && typeof contact.profile_pic !== 'string')) {
            throw new AccessError(503, 'Mismatched contact write result. Please retry.');
        }
        ids.add(contact.id);
    }
    return data;
}

export async function upsertHorizontalContact(db: Db, pageId: string, row: ContactWrite, expectedId?: string) {
    const [contact] = await upsertHorizontalContacts(db, pageId, [row]);
    if (expectedId !== undefined && contact.id !== expectedId) {
        throw new AccessError(503, 'Contact changed during write. Please retry.');
    }
    return contact;
}
