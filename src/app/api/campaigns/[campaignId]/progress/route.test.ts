import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from './route';

const mocks = vi.hoisted(() => ({ session: vi.fn(), db: vi.fn() }));
vi.mock('@/lib/get-session', () => ({ getSessionFromRequest: mocks.session }));
vi.mock('@/lib/supabase', () => ({ getSupabaseAdmin: mocks.db }));

const read = () => GET({} as never, { params: Promise.resolve({ campaignId: 'saved' }) });
const job = {
    status: 'sending', background_delivery_enabled: true, sent_count: 50, failed_count: 2, total_recipients: 200,
    pages: { user_pages: [{ user_id: 'actor' }], campaign_delivery_lease_until: new Date(Date.now() + 180000).toISOString() }
};
const builder = { select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), maybeSingle: vi.fn() };
describe('read-only campaign progress', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.session.mockResolvedValue({ user: { id: 'actor' } });
        mocks.db.mockReturnValue({ from: () => builder });
        builder.maybeSingle.mockResolvedValue({ data: job });
    });
    it('checks membership in the same read without retrieving any content or tokens', async () => {
        const response = await read();
        expect(await response.json()).toMatchObject({ queued: true, sent: 50, failed: 2, remaining: 148 });
        expect(builder.eq).toHaveBeenCalledWith('pages.user_pages.user_id', 'actor');
        expect(builder.select.mock.calls[0][0]).not.toMatch(/access_token|message_text|\*/);
        expect(response.headers.get('cache-control')).toContain('no-store');
    });
    it('denies anonymous or revoked access', async () => {
        mocks.session.mockResolvedValueOnce(null);
        expect((await read()).status).toBe(401);
        expect(mocks.db).not.toHaveBeenCalled();
        builder.maybeSingle.mockResolvedValueOnce({ data: { ...job, pages: { user_pages: [] } } });
        expect((await read()).status).toBe(404);
    });
    it('keeps backoff, reports completion and yields free or stopped queues for guarded rechecks', async () => {
        const next = new Date(Date.now() + 600000).toISOString();
        builder.maybeSingle.mockResolvedValueOnce({ data: { ...job, next_attempt_at: next } })
            .mockResolvedValueOnce({ data: { ...job, status: 'completed' } })
            .mockResolvedValueOnce({ data: { ...job, pages: { ...job.pages, campaign_delivery_lease_until: null } } })
            .mockResolvedValueOnce({ data: { ...job, background_delivery_enabled: false } });
        expect(await (await read()).json()).toMatchObject({ nextAttemptAt: next });
        expect(await (await read()).json()).toMatchObject({ success: true, remaining: 0 });
        expect((await read()).status).toBe(204);
        expect((await read()).status).toBe(204);
    });
});
