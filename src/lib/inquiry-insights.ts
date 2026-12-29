import { traceFunction, traceProgress } from '@/lib/operation-telemetry';
import { databaseRequest, ownerRequestTimeout } from './database-request';
import { classifyMessengerSystemMessage, type MessengerSystemSignal } from './messaging-auto-tag';

export type InquiryEvent = {
    message_id: string;
    kind: 'inbound' | 'outbound' | 'stage';
    source: 'messenger';
    occurred_at: string | null;
    time_basis: 'provider';
    stage?: string;
};

/** Only actual message events start inquiries. Receipts, referrals and postbacks
 * must not manufacture messages or replace missing source times with now(). */
export function inquiryEventFromWebhook(pageFacebookId: string, event: any): { event: InquiryEvent; psid: string } | null {
    if (!event?.message || event.message.is_deleted || event.message.is_unsent) return null;
    const sender = event.sender?.id, recipient = event.recipient?.id;
    if (typeof sender !== 'string' || typeof recipient !== 'string') return null;
    const outbound = sender === pageFacebookId;
    if ((!outbound && recipient !== pageFacebookId) || sender === recipient || !outbound && event.message.is_echo) return null;
    const mid = typeof event.message.mid === 'string' ? event.message.mid : '';
    let at: Date | null = null;
    if (typeof event.timestamp === 'number' && Number.isFinite(event.timestamp)) at = new Date(event.timestamp);
    else if (typeof event.timestamp === 'string' && event.timestamp.trim()) {
        at = /^\d+$/.test(event.timestamp) ? new Date(Number(event.timestamp)) : new Date(event.timestamp);
    }
    const stage = outbound && typeof event.message.text === 'string' ? classifyMessengerSystemMessage(event.message.text) : null;
    return {
        psid: outbound ? recipient : sender,
        event: { message_id: mid, kind: stage ? 'stage' : outbound ? 'outbound' : 'inbound', source: 'messenger',
            occurred_at: at && Number.isFinite(at.getTime()) ? at.toISOString() : null,
            time_basis: 'provider', ...(stage ? { stage } : {}) }
    };
}

async function captureWebhookInquiryImplementation(db: any, pageId: string, pageFacebookId: string, event: any,
    contactId?: string, newContact = false): Promise<void> {
    const events = (Array.isArray(event) ? event : [event]).flatMap(item => {
        const parsed = inquiryEventFromWebhook(pageFacebookId, item);
        return parsed ? [parsed] : [];
    });
    if (!events.length) return;
    const psid = events[0].psid;
    if (events.some(item => item.psid !== psid)) throw new Error('Mixed webhook recipients');
    const payload = events.map(item => item.event);
    if (!contactId) {
        const result = await databaseRequest<any>(db.rpc('record_webhook_echo_inquiries', {
            p_page: pageId, p_psid: psid, p_events: payload
        }), ownerRequestTimeout('inquiry'));
        if (result.error) throw result.error;
        traceProgress({ completedUnits: events.length });
        return;
    }
    const result = await databaseRequest<any>(db.rpc('record_tokko_inquiry_events', {
        p_page: pageId, p_contact: contactId, p_events: payload, p_new_contact: newContact
    }), ownerRequestTimeout('inquiry'));
    if (result.error) throw result.error;
    traceProgress({ completedUnits: 1 });
}

/** Reuse already-authorized history responses; this performs no Meta reads.
 * Only provider IDs/times after the SQL activation watermark are accepted. */
async function captureSavedInquiryMessagesImplementation(db: any, page: { id: string; fb_page_id: string }, psid: string,
    messages: { id?: string; message?: string; from?: { id?: string }; created_time?: string }[],
    resolveContact?: () => Promise<{ id: string } | null>,
    saveGroup?: (contact: string, events: InquiryEvent[]) => Promise<void>,
    signals?: Set<MessengerSystemSignal>): Promise<void> {
    if (!psid || psid === page.fb_page_id) return;
    const events: (InquiryEvent & { occurred_at: string; collector: 'saved_history' })[] = [];
    for (const message of messages) {
        const sender = message.from?.id;
        const outbound = sender === page.fb_page_id;
        if (!outbound && sender !== psid) continue;
        // A Page stage echo can tag a recent contact even when it lacks the
        // provider metadata required for a durable inquiry event.
        const stage = outbound && typeof message.message === 'string' ? classifyMessengerSystemMessage(message.message) : null;
        if (stage) signals?.add(stage);
        if (!message.id || typeof message.id !== 'string' || !message.created_time) continue;
        const at = Date.parse(message.created_time);
        if (!Number.isFinite(at)) continue;
        events.push({ message_id: message.id, kind: stage ? 'stage' : outbound ? 'outbound' : 'inbound',
            source: 'messenger', occurred_at: new Date(at).toISOString(), time_basis: 'provider',
            collector: 'saved_history', ...(stage ? { stage } : {}) });
    }
    if (!events.length) return;
    events.sort((a, b) => a.occurred_at < b.occurred_at ? -1 : a.occurred_at > b.occurred_at ? 1 : 0);
    const contact = resolveContact ? await resolveContact() : await (async () => {
        const result = await databaseRequest<any>(db.from('contacts').select('id').eq('page_id', page.id).eq('psid', psid).maybeSingle());
        if (result.error) throw result.error;
        return result.data;
    })();
    if (!contact?.id) return;
    for (let offset = 0; offset < events.length; offset += 100) {
        const group = events.slice(offset, offset + 100);
        if (saveGroup) await saveGroup(contact.id, group);
        else {
            const result = await databaseRequest<any>(db.rpc('record_tokko_inquiry_events', {
                p_page: page.id, p_contact: contact.id, p_events: group, p_new_contact: false
            }), ownerRequestTimeout('inquiry'));
            if (result.error) throw result.error;
        }
        traceProgress({ completedUnits: 1 });
    }
}

export type InquiryReport = {
    can_manage: boolean;
    definition_version: string; as_of: string; timezone: string;
    filters: { from: string; to: string; kind: string; horizon_hours: number };
    collection: { started_at: string | null; returning_after_days: number; response_sla_minutes: number;
        last_received_at: string | null; last_event_at: string | null; invalid_events: number; historical_events_ignored: number };
    episodes: { total: number; unique_contacts: number; new_contacts: number; returning_contacts: number; mature: number; provisional: number; censored: number };
    funnel: { qualified: number; order_created: number; converted: number; qualified_rate: number | null; converted_rate: number | null };
    response: { replied: number; human_replied: number; automated_replied: number; unknown_source_messages: number;
        median_minutes: number | null; p90_minutes: number | null; sla_eligible: number; sla_met: number; sla_rate: number | null;
        mature_unanswered: number; unanswered_rate: number | null };
    contact_coverage: { total: number; first_interaction_known: number; last_inbound_known: number; first_interaction_fraction: number | null };
    items: { episode_id: number; contact_id: string; name: string | null; psid: string; kind: string; started_at: string;
        last_inbound_at: string; inbound_messages: number; mature: boolean; first_reply_at: string | null; stage: string }[];
};

export const captureWebhookInquiry = traceFunction('inquiry_capture', captureWebhookInquiryImplementation);

export const captureSavedInquiryMessages = traceFunction('inquiry_capture', captureSavedInquiryMessagesImplementation);
