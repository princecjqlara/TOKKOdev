import type { getSupabaseAdmin } from './supabase';
import { databaseRequest } from './database-request';
import { upsertHorizontalChildren } from './shards/child-write';
import { captureSavedInquiryMessages, type InquiryEvent } from './inquiry-insights';
import { isWithinMessagingAutoTagWindow, MESSENGER_STAGE_TAG_NAMES,
    type MessengerLeadStage, type MessengerSystemSignal } from './messaging-auto-tag';

type Database = ReturnType<typeof getSupabaseAdmin>;
export type MessengerTagMessage = { id?: string; created_time?: string; message?: string; from?: { id?: string } };
export type MessagingAutoTagIds = Record<MessengerLeadStage, string>;
type PageTag = { id: string; name: string; is_default: boolean };
type PageContact = { id: string; psid?: string; last_inbound_at: string | null };

function findTagIds(tags: PageTag[]) {
    const defaults = new Map(tags.filter(tag => tag.is_default).map(tag => [tag.name, tag.id]));
    return Object.fromEntries(Object.entries(MESSENGER_STAGE_TAG_NAMES)
        .map(([stage, name]) => [stage, defaults.get(name)])) as Partial<MessagingAutoTagIds>;
}

function complete(ids: Partial<MessagingAutoTagIds>): ids is MessagingAutoTagIds {
    return Object.keys(MESSENGER_STAGE_TAG_NAMES).every(stage => Boolean(ids[stage as MessengerLeadStage]));
}

export async function loadMessagingAutoTagIds(db: Database, pageId: string): Promise<MessagingAutoTagIds> {
    const { data: tags, error } = await databaseRequest(db.from('tags').select('id,name,is_default')
        .eq('owner_type', 'page').eq('owner_id', pageId));
    if (error) throw error;
    let ids = findTagIds(tags || []);
    if (!complete(ids)) {
        const restored = await databaseRequest(db.rpc('ensure_page_default_tags', { p_page_id: pageId }));
        if (restored.error) throw new Error(`Could not restore required Page tags: ${restored.error.message || restored.error.code}`);
        ids = findTagIds([...(tags || []), ...(Array.isArray(restored.data) ? restored.data : [])]);
    }
    if (!complete(ids)) throw new Error('Required Page tags are missing');
    return ids;
}

/** Reuse the same observed Messenger events for imports, echoes, and the background scan. */
export function createContactMessagingAutoTagger(db: Database, page: {
    id: string; fb_page_id: string; messaging_auto_tag_enabled?: boolean;
}, initialIds?: MessagingAutoTagIds, saveGroup?: (contact: string, events: InquiryEvent[]) => Promise<void>,
    saveTags?: (rows: { contact_id: string; tag_id: string }[]) => Promise<void>) {
    let idsPromise: Promise<MessagingAutoTagIds> | undefined = initialIds ? Promise.resolve(initialIds) : undefined;
    // This cache belongs to one Page and one worker invocation. Never retain
    // contacts or authorization decisions across requests.
    const contacts = new Map<string, Promise<PageContact | null>>();
    // Larger inquiry groups must not fan out into forty simultaneous writes.
    const tagWrites = new Set<Promise<void>>();
    const resolveContact = (psid: string): Promise<PageContact | null> => {
        let pending = contacts.get(psid);
        if (!pending) {
            pending = (async () => {
                const { data, error } = await databaseRequest(db.from('contacts').select('id,last_inbound_at')
                    .eq('page_id', page.id).eq('psid', psid).maybeSingle());
                if (error) throw error;
                return data as PageContact | null;
            })().catch(error => { contacts.delete(psid); throw error; });
            contacts.set(psid, pending);
        }
        return pending;
    };

    const applyTags = async (psid: string, messages: MessengerTagMessage[]): Promise<boolean> => {
        const signals = new Set<MessengerSystemSignal>();
        await captureSavedInquiryMessages(db, page, psid, messages, () => resolveContact(psid), saveGroup, signals);
        if (page.messaging_auto_tag_enabled === false || !signals.size) return false;
        // Contacts are shared by Page. Only a real recent inbound message makes
        // a contact eligible; a stage echo must never open or extend that window.
        const contact = await resolveContact(psid);
        if (!contact || !isWithinMessagingAutoTagWindow(contact.last_inbound_at)) return false;
        if (!idsPromise) {
            idsPromise = loadMessagingAutoTagIds(db, page.id).catch(error => {
                idsPromise = undefined;
                throw error;
            });
        }
        const ids = await idsPromise;
        const targetIds = new Set<string>();
        for (const signal of signals) targetIds.add(ids[signal === 'order_created' ? 'converted' : signal]);
        if (!contact?.id) throw new Error('Could not resolve contact for Messenger tags');
        const rows = [...targetIds].map(tagId => ({ contact_id: contact.id, tag_id: tagId }));
        if (saveTags) {
            await saveTags(rows);
            return true;
        }
        while (tagWrites.size >= 10) await Promise.race(tagWrites);
        const write = process.env.TOKKO_HORIZONTAL_OWNERS === '1'
            ? upsertHorizontalChildren(db, 'contact_tags', rows)
            : databaseRequest(db.from('contact_tags').upsert(rows, {
                onConflict: 'contact_id,tag_id', ignoreDuplicates: true
            }));
        // A failed contact releases its slot without rejecting other waiters.
        const slot = write.then(() => {}, () => {}).finally(() => tagWrites.delete(slot));
        tagWrites.add(slot);
        const assigned = await write;
        if (assigned.error) throw assigned.error;
        return true;
    };
    return Object.assign(applyTags, {
        async primeContacts(psids: string[], saved?: PageContact[]) {
            // Only seed this Page's invocation. Missing rows use the bounded lookup below.
            if (Array.isArray(saved)) {
                const requested = new Set(psids);
                for (const contact of saved) {
                    if (contact?.id && contact.psid && requested.has(contact.psid) && contact.psid !== page.fb_page_id) {
                        contacts.set(contact.psid, Promise.resolve(contact));
                    }
                }
            }
            const unique = [...new Set(psids)].filter(psid => psid && psid !== page.fb_page_id && !contacts.has(psid));
            for (let offset = 0; offset < unique.length; offset += 100) {
                const batch = unique.slice(offset, offset + 100);
                const { data, error } = await databaseRequest(db.from('contacts').select('id,psid,last_inbound_at')
                    .eq('page_id', page.id).in('psid', batch));
                if (error) throw error;
                const found = new Map((data as PageContact[] || []).map(contact => [contact.psid, contact]));
                for (const psid of batch) contacts.set(psid, Promise.resolve(found.get(psid) || null));
            }
        }
    });
}
