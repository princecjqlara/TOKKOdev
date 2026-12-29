import { measuredFetch as fetch } from './operation-telemetry';
import { databaseRequest, ownerRequestTimeout } from './database-request';
import { getPageConversationsBatch } from './facebook';
import { inquiryEventFromWebhook } from './inquiry-insights';
import { loadMessagingAutoTagIds } from './messaging-auto-tag-sync';
import { MESSAGING_AUTO_TAG_WINDOW_MS } from './messaging-auto-tag';
import { requestWithTimeout } from './request-timeout';
import type { getSupabaseAdmin } from './supabase';

type Page = { id: string; fb_page_id: string; access_token: string; messaging_auto_tag_checked_at: string;
    messaging_auto_tag_cursor: string | null; messaging_auto_tag_scan_started_at: string | null; checkpoint?: State };
type Conversation = { conversation_id: string; psid: string | null; continuation: string | null; done: boolean; revision: number };
type State = { batch: { since_at: string; next_cursor: string | null } | null; conversations: Conversation[]; tagged?: number; more?: boolean };
type Message = { id: string; created_time: string; from?: { id?: string }; message?: string };

// Persist only the opaque cursor. Never persist a Graph URL containing credentials.
export function historyContinuation(next: string | undefined, conversationId: string): string | null {
    if (!next) return null;
    const url = new URL(next);
    if (url.protocol !== 'https:' || url.hostname !== 'graph.facebook.com' || url.port || url.username || url.password
        || !url.pathname.endsWith(`/${encodeURIComponent(conversationId)}/messages`)) throw new Error('Unexpected Messenger pagination URL');
    const cursor = url.searchParams.get('after');
    if (!cursor || cursor.length > 8192) throw new Error('Missing Messenger continuation');
    return cursor;
}

/** Each provider page is committed with its events, tags and cursor in one leased transaction. */
export async function processResumableMessagingScan(db: ReturnType<typeof getSupabaseAdmin>, page: Page, owner: string,
    signal: AbortSignal, deadline: number, conversationLimit = 10) {
    const checkpoint = async (action: string, payload = {}): Promise<State> => {
        const result = await databaseRequest(db.rpc('messaging_scan_checkpoint', {
            p_page: page.id, p_owner: owner, p_action: action, p_payload: payload
        }), ownerRequestTimeout('checkpoint'));
        if (result.error) throw result.error;
        return result.data as State;
    };
    let state = page.checkpoint ?? await checkpoint('load');
    let tagsReady = false;
    if (!state.batch) {
        const since = new Date(Math.max(Date.parse(page.messaging_auto_tag_checked_at) || 0,
            Date.parse(page.messaging_auto_tag_scan_started_at || new Date().toISOString()) - MESSAGING_AUTO_TAG_WINDOW_MS)).toISOString();
        const batch = await getPageConversationsBatch(page.fb_page_id, page.access_token, {
            limit: Math.max(1, Math.min(10, Math.floor(conversationLimit))), after: page.messaging_auto_tag_cursor,
            sinceTimestamp: since, signal
        });
        if (batch.conversations.length === 0 && !batch.nextCursor && page.messaging_auto_tag_scan_started_at) {
            signal.throwIfAborted();
            // There is no saved batch or remaining history. Match the claimed scan before releasing it.
            const { data, error } = await databaseRequest(db.from('pages').update({
                messaging_auto_tag_checked_at: page.messaging_auto_tag_scan_started_at,
                messaging_auto_tag_cursor: null,
                messaging_auto_tag_scan_started_at: null,
                messaging_auto_tag_owner: null,
                messaging_auto_tag_lease_until: null,
                messaging_auto_tag_last_error: null,
                messaging_auto_tag_attempted_at: 'now'
            }).eq('id', page.id).eq('messaging_auto_tag_enabled', true)
                .eq('messaging_auto_tag_owner', owner).gt('messaging_auto_tag_lease_until', 'now')
                .eq('messaging_auto_tag_scan_started_at', page.messaging_auto_tag_scan_started_at)
                .select('id').maybeSingle());
            if (error) throw error;
            if (!data) throw new Error('Stale messaging scan lease');
            return { pages: 1, pageId: page.id, conversations: 0, tagged: 0, more: false };
        }
        state = await checkpoint('start', { since, next_cursor: batch.nextCursor, conversations: batch.conversations.map(conversation => {
            const participants = conversation.participants?.data?.filter(p => p.id !== page.fb_page_id) || [];
            return { id: conversation.id, psid: participants.length === 1 ? participants[0].id : null, done: participants.length !== 1 };
        }) });
    }
    let tagged = 0, reads = 0;
    const restarted = new Set<string>();
    while (state.conversations.some(c => !c.done)) {
        // Reserve time for a database checkpoint/release. A normal yield is not a worker failure.
        if (signal.aborted || Date.now() >= deadline - (reads ? 6000 : 500) || reads >= 10) {
            await checkpoint('yield');
            return { pages: 1, pageId: page.id, conversations: state.conversations.filter(c => c.done).length, tagged, more: true, yielded: true };
        }
        const conversation = state.conversations.find(c => !c.done)!;
        const url = new URL(`https://graph.facebook.com/v21.0/${encodeURIComponent(conversation.conversation_id)}/messages`);
        url.searchParams.set('fields', 'id,message,from,created_time');url.searchParams.set('limit', '100');
        if (conversation.continuation) url.searchParams.set('after', conversation.continuation);
        const { response, body } = await requestWithTimeout(async requestSignal => {
            const response = await fetch(url, { headers: { Authorization: `Bearer ${page.access_token}` }, signal: requestSignal, cache: 'no-store' });
            const body: { data?: Message[]; paging?: { next?: string }; error?: { code?: number; message?: string } } = await response.json();
            return { response, body };
        }, 5000, 'Messenger history request timed out', signal);
        reads++;
        if (!response.ok || body.error) {
            // Meta invalid-parameter errors on a continuation may indicate an expired cursor.
            // Only one restart per conversation/invocation; access and rate-limit errors never reset it.
            if (body.error?.code === 100 && conversation.continuation && !restarted.has(conversation.conversation_id)) {
                restarted.add(conversation.conversation_id);
                state = await checkpoint('reset', { conversation_id: conversation.conversation_id, revision: conversation.revision });
                continue;
            }
            throw new Error(`Messenger history request failed (HTTP ${response.status})`);
        }
        if (!Array.isArray(body.data) || body.data.length > 100) throw new Error('Messenger history returned incomplete data');
        const sinceMs = Date.parse(state.batch!.since_at);
        let crossedWindow = false;
        const events = body.data.flatMap(message => {
            const at = Date.parse(message.created_time);
            if (!message.id || !Number.isFinite(at)) throw new Error('Messenger history returned missing message identifiers or timestamps');
            if (at < sinceMs) { crossedWindow = true; return []; }
            if (![page.fb_page_id, conversation.psid].includes(message.from?.id || '')) return [];
            const parsed = inquiryEventFromWebhook(page.fb_page_id, { sender: { id: message.from!.id },
                recipient: { id: message.from!.id === page.fb_page_id ? conversation.psid : page.fb_page_id },
                timestamp: at, message: { mid: message.id, text: message.message } });
            return parsed ? [{ ...parsed.event, collector: 'saved_history' }] : [];
        }).sort((a, b) => String(a.occurred_at).localeCompare(String(b.occurred_at)));
        const next = crossedWindow ? null : historyContinuation(body.paging?.next, conversation.conversation_id);
        if (next && next === conversation.continuation) throw new Error('Repeated Messenger continuation');
        // The history checkpoint only uses default tags for stage events.
        // Finish tag repair before advancing the cursor for any such event.
        if (!tagsReady && events.some(event => event.kind === 'stage')) {
            await loadMessagingAutoTagIds(db, page.id);
            tagsReady = true;
        }
        state = await checkpoint('history', { conversation_id: conversation.conversation_id, revision: conversation.revision,
            events, continuation: next, done: !next });
        tagged += state.tagged || 0;
    }
    const conversations = state.conversations.length;
    const finished = await checkpoint('finish');
    return { pages: 1, pageId: page.id, conversations, tagged, more: Boolean(finished.more) };
}
