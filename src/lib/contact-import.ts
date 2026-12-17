import { traceFunction, traceProgress } from '@/lib/operation-telemetry';
import { randomUUID } from 'node:crypto';
import { getSupabaseAdmin } from './supabase';
import { databaseRequest } from './database-request';
import { getPageConversationsBatch, isFacebookReauthRequired } from './facebook';
import { normalizeContactName } from './contact-names';
import { getPhilippinesHour } from './philippines-time';
import { createContactMessagingAutoTagger } from './messaging-auto-tag-sync';
import { createImportInquiryWriter, createImportTagWriter, INQUIRY_GROUP_LIMIT } from './import-inquiry-batch';
import { AccessError } from './account-security';

export const CONTACT_IMPORT_FOLDERS = ['inbox', 'other', 'page_done', 'spam'] as const;
export type ContactImportFolder = typeof CONTACT_IMPORT_FOLDERS[number];
type Database = ReturnType<typeof getSupabaseAdmin>;
type ImportJob = {
    page_id: string; run_id: string; status: string; folder: ContactImportFolder; cursor: string | null;
    processed_count: number; started_at: string; retry_after: string | null; last_error: string | null;
};
type ClaimedImport = ImportJob & { fb_page_id: string; access_token: string; auto_tag: boolean; messaging_auto_tag_enabled: boolean };
export type ContactImportResult = {
    success: boolean; durable: boolean; partial: boolean; pageId?: string; syncRunId?: string; syncStartedAt?: string;
    cursor?: string | null; folder?: ContactImportFolder; totalSynced?: number; synced: number; failed: number;
    waiting?: boolean; retryAfterMs?: number; idle?: boolean; tagged?: number; tagFailures?: number; message?: string;
};
function one<T>(data: T | T[] | null): T | null { return Array.isArray(data) ? data[0] || null : data; }
function timestamp(value: unknown): string | null {
    const time = typeof value === 'string' ? Date.parse(value) : NaN;
    return Number.isFinite(time) ? new Date(time).toISOString() : null;
}
function progress(job: ImportJob, extra: Partial<ContactImportResult> = {}): ContactImportResult {
    return { success: true, durable: true, partial: job.status !== 'completed', pageId: job.page_id,
        syncRunId: job.run_id, syncStartedAt: job.started_at, cursor: job.cursor, folder: job.folder,
        totalSynced: job.processed_count, synced: 0, failed: 0, ...extra };
}
function migrationError(error: { code?: string; message?: string }) {
    if (error.code === 'PGRST202' || error.code === '42P01') {
        throw new AccessError(503, 'Contact import setup is missing. Install migration_durable_contact_import.sql before syncing.');
    }
    throw error;
}

/** A single fast, durable slice. Saving contacts and moving the cursor share one SQL transaction. */
async function processContactImportImplementation(options: {
    pageId?: string; syncRunId?: string; autoTag?: boolean; supabase?: Database;
} = {}): Promise<ContactImportResult> {
    const db = options.supabase || getSupabaseAdmin();
    let requested: ImportJob | null = null;
    if (options.pageId) {
        const result = await databaseRequest(db.rpc('request_contact_import', {
            p_page_id: options.pageId,
            p_run_id: /^[a-f\d-]{36}$/i.test(options.syncRunId || '') ? options.syncRunId : null,
            p_auto_tag: options.autoTag !== false
        }));
        if (result.error) migrationError(result.error);
        requested = one<ImportJob>(result.data);
        if (!requested) throw new Error('Contact import did not return its checkpoint.');
        if (requested.status === 'completed') return progress(requested); // read-only poll, not a newly completed import
        if (requested.status === 'blocked') throw new AccessError(403, requested.last_error || 'Reconnect this Facebook Page before syncing.');
        const delay = Date.parse(requested.retry_after || '') - Date.now();
        if (delay > 0) return progress(requested, { waiting: true, retryAfterMs: Math.min(30_000, delay),
            message: 'Import is waiting for its saved retry time.' });
    }
    const owner = randomUUID();
    const claim = await databaseRequest(db.rpc('claim_contact_import', { p_owner: owner, p_page_id: options.pageId || null }));
    if (claim.error) migrationError(claim.error);
    const job = one<ClaimedImport>(claim.data);
    if (!job) {
        return requested ? progress(requested, { waiting: true, retryAfterMs: 2000,
            message: 'Import is queued or another worker is saving this batch. Progress is retained.' })
            : { success: true, durable: true, partial: false, synced: 0, failed: 0, idle: true };
    }

    traceProgress({ queueAgeMs: Date.now() - Date.parse(job.started_at) });
    let stage: 'fetch_conversations' | 'save_contacts' | 'apply_tags' = 'fetch_conversations';
    try {
        const autoTag = job.auto_tag && job.messaging_auto_tag_enabled !== false;
        const batch = await getPageConversationsBatch(job.fb_page_id, job.access_token, {
            limit: autoTag ? 100 : 500, after: job.cursor, folder: job.folder, includeMessages: autoTag, messageLimit: 20,
            signal: AbortSignal.timeout(12_000)
        });
        if (batch.nextCursor && batch.nextCursor === job.cursor) throw new Error('Facebook returned a repeated contact cursor; checkpoint retained.');
        const contacts = new Map<string, { psid: string; name: string | null; last_interaction_at: string | null;
            last_inbound_at: string | null; best_contact_hour: number | null }>();
        const histories = new Map<string, NonNullable<typeof batch.conversations[number]['messages']>['data']>();
        for (const conversation of batch.conversations) {
            if (!Array.isArray(conversation.participants?.data)) throw new Error('Facebook omitted conversation participants; checkpoint retained.');
            const participants = conversation.participants?.data?.filter(person => person.id && person.id !== job.fb_page_id) || [];
            if (participants.length !== 1) continue;
            const participant = participants[0];
            const messages = conversation.messages?.data || [];
            const interaction = timestamp(conversation.updated_time);
            const previous = contacts.get(participant.id);
            const prior = previous?.last_interaction_at;
            const newestInteraction = prior && (!interaction || prior > interaction) ? prior : interaction;
            let name = normalizeContactName(participant.name);
            let newestMs = -Infinity;
            // Preserve provider name priority while scanning unsorted histories once.
            for (const message of messages) {
                if (message.from?.id !== participant.id) continue;
                name ??= normalizeContactName(message.from.name);
                const ms = typeof message.created_time === 'string' ? Date.parse(message.created_time) : NaN;
                if (ms > newestMs) newestMs = ms;
            }
            let newestInbound = previous?.last_inbound_at ?? null;
            if (Number.isFinite(newestMs) && (!newestInbound || newestMs > Date.parse(newestInbound))) {
                newestInbound = new Date(newestMs).toISOString();
            }
            contacts.set(participant.id, { psid: participant.id,
                name: name ?? previous?.name ?? null,
                last_interaction_at: newestInteraction, last_inbound_at: newestInbound,
                best_contact_hour: newestInteraction ? getPhilippinesHour(new Date(newestInteraction)) : null });
            if (autoTag && messages.length) {
                const history = histories.get(participant.id);
                if (history) history.push(...messages);
                else histories.set(participant.id, messages.slice());
            }
        }
        const nextFolder = batch.nextCursor ? job.folder : CONTACT_IMPORT_FOLDERS[CONTACT_IMPORT_FOLDERS.indexOf(job.folder) + 1] || null;
        stage = 'save_contacts';
        const pending = [...histories.entries()];
        const withContacts = pending.length > 0 && pending.length <= 100;
        const saved = await databaseRequest(db.rpc(withContacts ? 'tokko_finish_import_with_contacts' : 'finish_contact_import_slice', {
            ...(withContacts ? { p_history_psids: pending.map(([psid]) => psid) } : {}),
            p_page_id: job.page_id, p_owner: owner, p_contacts: [...contacts.values()],
            p_next_cursor: batch.nextCursor, p_next_folder: nextFolder
        }));
        if (saved.error) throw saved.error;
        const checkpoint = one<ImportJob & { history_contacts?: { id: string; psid: string; last_inbound_at: string | null }[] }>(saved.data);
        if (!checkpoint) throw new Error('The contact import checkpoint was not confirmed.');
        if (checkpoint.status === 'completed') traceProgress({ completedUnits: 1 });

        // Optional tag work follows the saved import. It never delays the next
        // Facebook page behind per-contact profile or message-history requests.
        let tagged = 0, tagFailures = 0;
        if (pending.length) {
            stage = 'apply_tags';
            const tagger = createContactMessagingAutoTagger(db, { id: job.page_id, fb_page_id: job.fb_page_id },
                undefined, createImportInquiryWriter(db, job.page_id), createImportTagWriter(db));
            const tagStartedAt = Date.now();
            // Resolve the persisted contacts once for this slice, after its
            // atomic checkpoint. A failed optional lookup cannot undo the import.
            try { await tagger.primeContacts(pending.map(([psid]) => psid), checkpoint.history_contacts); }
            catch { return progress(checkpoint, { synced: contacts.size, tagged: 0, tagFailures: pending.length }); }
            for (let i = 0; i < pending.length; i += INQUIRY_GROUP_LIMIT) {
                if (Date.now() - tagStartedAt > 5000) { tagFailures += pending.length - i; break; }
                const results = await Promise.allSettled(pending.slice(i,i + INQUIRY_GROUP_LIMIT).map(async ([psid,messages]) => tagger(psid, messages)));
                tagged += results.filter(result => result.status === 'fulfilled' && result.value).length;
                tagFailures += results.filter(result => result.status === 'rejected').length;
            }
        }
        return progress(checkpoint, { synced: contacts.size, tagged, tagFailures,
            message: checkpoint.status === 'completed' ? 'All available Messenger folders have been imported.' : 'Saved contacts; continuing the remaining folders.' });
    } catch (error) {
        const reconnect = isFacebookReauthRequired(error);
        const failure = error && typeof error === 'object' ? error as { code?: number | string; status?: number; retryAfterMs?: number } : {};
        const rateLimited = failure.status === 429 || [4,17,32,341,613].includes(Number(failure.code));
        const suggestedDelay = failure.retryAfterMs ?? 0;
        const providerDelay = stage === 'fetch_conversations' && Number.isFinite(suggestedDelay)
            ? Math.max(0, Math.min(suggestedDelay, 86_400_000)) : 0;
        const retryDelay = Math.max(rateLimited ? 60_000 : 5000, providerDelay);
        console.warn('[CONTACT_IMPORT] Slice interrupted', {
            stage, code: /^(\d{1,6}|[0-9A-Z]{5}|PGRST\d{3}|DATABASE_TIMEOUT)$/.test(String(failure.code)) ? failure.code : null,
            status: Number.isInteger(failure.status) ? failure.status : null,
            retryAfterMs: reconnect ? null : retryDelay
        });
        const message = reconnect ? 'Facebook Page access expired or was revoked. Reconnect this Page to continue importing.'
            : rateLimited ? 'Facebook requested a cooldown. Import progress is saved for retry.'
            : 'Contact import failed; the saved checkpoint will be retried.';
        await databaseRequest(db.from('page_contact_imports').update({ status: reconnect ? 'blocked' : 'queued',
            retry_after: reconnect ? null : new Date(Date.now() + retryDelay).toISOString(),
            last_error: message, lease_owner: null, lease_until: null }).eq('page_id',job.page_id).eq('lease_owner',owner))
            .catch(() => {});
        await databaseRequest(db.rpc('release_page_sync_lease', { p_page_id: job.page_id, p_owner: owner })).catch(() => {});
        throw new AccessError(reconnect ? 403 : 503, message);
    }
}

export const processContactImport = traceFunction('import', processContactImportImplementation);
