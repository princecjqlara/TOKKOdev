import { afterEach, expect, it, vi } from 'vitest';
import { recordOutboundMessageEvents } from '../outbound-message-events';

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
});

const event = {
    pageId: 'page', messageId: 'one', sourceType: 'manual' as const,
    sentAt: '2026-12-27T08:00:00.000Z'
};

it('routes the latest event per message, including Page-only events', async () => {
    vi.stubEnv('TOKKO_HORIZONTAL_OWNERS', '1');
    const rpc = vi.fn().mockResolvedValue({ data: [{ message_id: 'one' }, { message_id: 'two' }], error: null });
    const db = { from: vi.fn(), rpc };
    expect(await recordOutboundMessageEvents(db, [
        event, { ...event, messageId: 'two' }, { ...event, messageId: ' ' }, { ...event, contactId: 'contact' }
    ])).toBe(true);
    expect(rpc).toHaveBeenCalledExactlyOnceWith('tokko_horizontal_upsert_children', {
        p_relation: 'outbound_message_events', p_ignore_duplicates: false,
        p_rows: [
            expect.objectContaining({ page_id: 'page', contact_id: 'contact', message_id: 'one', sent_at: event.sentAt }),
            expect.objectContaining({ page_id: 'page', contact_id: null, message_id: 'two', source_type: 'manual' })
        ]
    });
    expect(db.from).not.toHaveBeenCalled();
});

it('keeps audit failures nonfatal without a second write or exposing upstream details', async () => {
    vi.stubEnv('TOKKO_HORIZONTAL_OWNERS', '1');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const rpc = vi.fn().mockResolvedValue({ error: { code: 'PGRST202', message: 'private details' } });
    const from = vi.fn();
    expect(await recordOutboundMessageEvents({ from, rpc }, [event])).toBe(false);
    expect(await recordOutboundMessageEvents({ from }, [event])).toBe(false);
    expect(rpc).toHaveBeenCalledOnce();
    expect(from).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private details');
});

it('uses the existing message_id conflict key unless ownership is explicitly enabled', async () => {
    vi.stubEnv('TOKKO_HORIZONTAL_OWNERS', 'true');
    const upsert = vi.fn().mockResolvedValue({ error: null });
    const db = { from: vi.fn(() => ({ upsert })), rpc: vi.fn() };
    expect(await recordOutboundMessageEvents(db, [event])).toBe(true);
    expect(db.from).toHaveBeenCalledWith('outbound_message_events');
    expect(upsert).toHaveBeenCalledWith([expect.objectContaining({ message_id: 'one' })], { onConflict: 'message_id' });
    expect(db.rpc).not.toHaveBeenCalled();
});
