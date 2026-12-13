import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ process: vi.fn() }));
vi.mock('@/lib/messaging-auto-tag-worker', () => ({ processOneMessagingAutoTagPage: mocks.process }));
import { GET } from './route';

beforeEach(() => { vi.clearAllMocks(); });
afterEach(() => { vi.unstubAllEnvs(); });

describe('public messaging auto-tag worker', () => {
    it.each([undefined, 'legacy-worker-secret'])('runs without scheduler credentials when CRON_SECRET is %s', async secret => {
        vi.stubEnv('CRON_SECRET', secret ?? '');
        if (secret === undefined) delete process.env.CRON_SECRET;
        mocks.process.mockResolvedValue({ pages: 1, conversations: 10, tagged: 2 });

        const response = await GET(new Request('https://example.test/cron'));

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ success: true, pages: 1, conversations: 10, tagged: 2 });
        expect(mocks.process).toHaveBeenCalledOnce();
    });

    it('still reports worker failures after accepting an unauthenticated invocation', async () => {
        mocks.process.mockRejectedValue(new Error('Database unavailable'));

        const response = await GET(new Request('https://example.test/cron'));

        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({ error: 'Messaging auto-tag sync failed' });
    });

    it('services three independent Page claims in one request', async () => {
        mocks.process.mockResolvedValueOnce({ pages: 1, conversations: 4, tagged: 1, more: true })
            .mockResolvedValueOnce({ pages: 1, conversations: 0, tagged: 0 })
            .mockResolvedValueOnce({ pages: 0, conversations: 0, tagged: 0 });
        const response = await GET(new Request('https://example.test/cron?pages=3'));
        expect(await response.json()).toEqual({ success: true, pages: 2, conversations: 4, tagged: 1, more: true, failedPages: 0 });
        expect(mocks.process).toHaveBeenCalledTimes(3);
    });
    it('reports a partial failure and bounds an unexpected requested size', async () => {
        mocks.process.mockRejectedValueOnce(new Error('Page unavailable')).mockResolvedValue({ pages: 0, conversations: 0, tagged: 0 });
        const partial = await GET(new Request('https://example.test/cron?pages=2'));
        expect(await partial.json()).toMatchObject({ failedPages: 1 });
        expect((await GET(new Request('https://example.test/cron?pages=900'))).status).toBe(200);
        expect(mocks.process).toHaveBeenCalledTimes(3);
    });

    it('returns a failure status when every Page claim fails', async () => {
        mocks.process.mockRejectedValue(new Error('Database unavailable'));
        const response = await GET(new Request('https://example.test/cron?pages=2'));
        expect(response.status).toBe(500);
        expect(mocks.process).toHaveBeenCalledTimes(2);
    });
});
