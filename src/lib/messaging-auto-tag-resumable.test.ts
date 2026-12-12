import { afterEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ batch: vi.fn(), tags: vi.fn() }));
vi.mock('./facebook', () => ({ getPageConversationsBatch: mocks.batch }));
vi.mock('./messaging-auto-tag-sync', () => ({ loadMessagingAutoTagIds: mocks.tags }));
import { historyContinuation, processResumableMessagingScan } from './messaging-auto-tag-resumable';
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });
const page = { id: 'page', fb_page_id: 'fb', access_token: 'private-token', messaging_auto_tag_checked_at: '2026-12-01T00:00:00Z',
    messaging_auto_tag_cursor: null, messaging_auto_tag_scan_started_at: '2026-12-04T00:00:00Z' };
function fixture() {
    const state: any = { batch: null, conversations: [] };
    const rpc = vi.fn(async (_name, { p_action: action, p_payload: payload }) => {
        if (action === 'start') Object.assign(state, { batch: { since_at: payload.since }, conversations: payload.conversations.map((c: any) => ({
            conversation_id: c.id, psid: c.psid, done: c.done, revision: 0, continuation: null })) });
        if (action === 'history' || action === 'reset') {
            const c = state.conversations.find((c: any) => c.conversation_id === payload.conversation_id);
            Object.assign(c, { revision: c.revision + 1, continuation: action === 'reset' ? null : payload.continuation, done: payload.done || false });
        }
        return { data: structuredClone(state), error: null as Error | null };
    });
    mocks.batch.mockResolvedValue({ conversations: [{ id: 'thread', participants: { data: [{ id: 'customer' }] } }], nextCursor: 'outer' });
    const fetch = vi.fn();vi.stubGlobal('fetch', fetch);
    const run = () => processResumableMessagingScan({ rpc } as any, page, 'owner', new AbortController().signal, Date.now() + 18000);
    return { state, rpc, fetch, run };
}
const response = (next?: string) => ({ ok: true, status: 200, json: async () => ({ data: [
    { id: 'message', created_time: '2026-12-03T00:00:00Z', from: { id: 'customer' }, message: 'private customer text' }
], paging: next ? { next: `https://graph.facebook.com/v21.0/thread/messages?after=${next}&access_token=secret` } : undefined }) });
describe('durable history slices', () => {
    it.each([true, false])('finishes an empty final page only with the current lease (matched=%s)', async matched => {
        const f = fixture();
        mocks.batch.mockResolvedValue({ conversations: [], nextCursor: null });
        const update = {
            eq: vi.fn().mockReturnThis(), gt: vi.fn().mockReturnThis(), select: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({ data: matched ? { id: page.id } : null, error: null })
        };
        const table = { update: vi.fn(() => update) };
        const result = processResumableMessagingScan({ rpc: f.rpc, from: () => table } as any, page, 'owner',
            new AbortController().signal, Date.now() + 18000);
        if (matched) await expect(result).resolves.toMatchObject({ conversations: 0, more: false });
        else await expect(result).rejects.toThrow('Stale messaging scan lease');
        expect(table.update).toHaveBeenCalledWith(expect.objectContaining({
            messaging_auto_tag_checked_at: page.messaging_auto_tag_scan_started_at,
            messaging_auto_tag_owner: null, messaging_auto_tag_cursor: null
        }));
        expect(update.eq).toHaveBeenCalledWith('messaging_auto_tag_owner', 'owner');
        expect(update.eq).toHaveBeenCalledWith('messaging_auto_tag_enabled', true);
        expect(update.gt).toHaveBeenCalledWith('messaging_auto_tag_lease_until', 'now');
        expect(f.rpc.mock.calls.map(([,args]) => args.p_action)).toEqual(['load']);
    });
    it('keeps the checkpoint path when an empty provider page has another cursor', async () => {
        const f = fixture();
        mocks.batch.mockResolvedValue({ conversations: [], nextCursor: 'next' });
        await f.run();
        expect(f.rpc.mock.calls.map(([,args]) => args.p_action)).toEqual(['load', 'start', 'finish']);
        expect(f.rpc.mock.calls[1][1].p_payload.next_cursor).toBe('next');
    });
    it('yields beyond ten pages and resumes without refetching the outer conversation batch', async () => {
        const f = fixture();let count = 0;
        f.fetch.mockImplementation(async () => response(++count < 12 ? `cursor-${count}` : undefined));
        expect(await f.run()).toMatchObject({ yielded: true, more: true });
        expect(f.state.conversations[0].continuation).toBe('cursor-10');
        expect(await f.run()).toMatchObject({ conversations: 1 });
        expect(f.fetch).toHaveBeenCalledTimes(12);
        expect(mocks.batch).toHaveBeenCalledTimes(1);
        expect(mocks.tags).not.toHaveBeenCalled();
        expect(String(f.fetch.mock.calls[10][0])).toContain('after=cursor-10');
        expect(JSON.stringify(f.rpc.mock.calls)).not.toContain('private customer text');
        expect(JSON.stringify(f.rpc.mock.calls)).not.toContain('access_token');
    });
    it('restarts an expired cursor at the saved boundary and follows short continuation pages', async () => {
        const f = fixture();
        f.state.batch = { since_at: '2026-12-01T00:00:00Z' };
        f.state.conversations = [{ conversation_id: 'thread', psid: 'customer', revision: 2, continuation: 'expired', done: false }];
        f.fetch.mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ error: { code: 100 } }) })
            .mockResolvedValueOnce(response('new')).mockResolvedValueOnce(response());
        await f.run();
        expect(f.rpc.mock.calls.some(([, args]) => args.p_action === 'reset')).toBe(true);
        expect(String(f.fetch.mock.calls[1][0])).not.toContain('after=');
        expect(f.fetch).toHaveBeenCalledTimes(3);
        expect(mocks.batch).not.toHaveBeenCalled();
    });
    it('keeps the checkpoint when required stage tags cannot be restored', async () => {
        const f = fixture();
        f.fetch.mockResolvedValue({ ok: true, json: async () => ({ data: [
            { id: 'stage', created_time: '2026-12-03T00:00:00Z', from: { id: 'fb' }, message: 'Lead stage set to Converted' }
        ] }) });
        mocks.tags.mockRejectedValueOnce(new Error('tag repair failed'));
        await expect(f.run()).rejects.toThrow('tag repair failed');
        expect(f.state.conversations[0].revision).toBe(0);
        await f.run();
        expect(mocks.tags).toHaveBeenCalledTimes(2);
        expect(f.state.conversations[0].revision).toBe(1);
    });
    it('does not advance or finish when the atomic write fails', async () => {
        const f = fixture(); f.fetch.mockResolvedValue(response());
        const impl = f.rpc.getMockImplementation()!;
        f.rpc.mockImplementation(async (name, args) => args.p_action === 'history' ? { data: null, error: new Error('write failed') } : impl(name, args));
        await expect(f.run()).rejects.toThrow('write failed');
        expect(f.state.conversations[0].revision).toBe(0);
        expect(f.rpc.mock.calls.some(([, args]) => args.p_action === 'finish')).toBe(false);
    });
    it('does not reset a revoked access token', async () => {
        const f = fixture(); f.fetch.mockResolvedValue({ ok: false, status: 401, json: async () => ({ error: { code: 190, message: 'secret provider body' } }) });
        await expect(f.run()).rejects.toThrow('HTTP 401');
        expect(f.rpc.mock.calls.some(([, args]) => args.p_action === 'reset')).toBe(false);
    });
    it.each(['http://graph.facebook.com/thread/messages?after=x', 'https://evil.example/thread/messages?after=x',
        'https://graph.facebook.com/other/messages?after=x', 'https://graph.facebook.com/thread/messages?access_token=secret'])('rejects unsafe or incomplete pagination: %s', next => {
        expect(() => historyContinuation(next, 'thread')).toThrow();
    });
});
