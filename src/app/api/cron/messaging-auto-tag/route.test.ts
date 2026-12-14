import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ process: vi.fn() }));
vi.mock('@/lib/messaging-auto-tag-worker', () => ({ processOneMessagingAutoTagPage: mocks.process }));
import { GET } from './route';

beforeEach(() => { vi.clearAllMocks(); });
afterEach(() => { vi.unstubAllEnvs(); });

const secret = 'test-worker-credential'.repeat(2);
function scheduled(url: string) {
    vi.stubEnv('CRON_SECRET', secret);
    return new Request(url, { headers: { authorization: 'Bearer ' + secret } });
}
describe('authenticated messaging auto-tag worker', () => {
    it.each(['', secret])('rejects anonymous calls before accessing the queue', async configured => {
        vi.stubEnv('CRON_SECRET', configured);
        expect((await GET(new Request('https://example.test/cron'))).status).toBe(401);
        expect(mocks.process).not.toHaveBeenCalled();
    });

    it('still reports worker failures after accepting a scheduler credential', async () => {
        mocks.process.mockRejectedValue(new Error('Database unavailable'));

        const response = await GET(scheduled('https://example.test/cron'));

        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({ error: 'Messaging auto-tag sync failed' });
    });

    it('services three independent Page claims in one request', async () => {
        mocks.process.mockResolvedValueOnce({ pages: 1, conversations: 4, tagged: 1, more: true })
            .mockResolvedValueOnce({ pages: 1, conversations: 0, tagged: 0 })
            .mockResolvedValueOnce({ pages: 0, conversations: 0, tagged: 0 });
        const response = await GET(scheduled('https://example.test/cron?pages=3'));
        expect(await response.json()).toEqual({ success: true, pages: 2, conversations: 4, tagged: 1, more: true, failedPages: 0 });
        expect(mocks.process).toHaveBeenCalledTimes(3);
    });
    it('reports a partial failure and bounds an unexpected requested size', async () => {
        mocks.process.mockRejectedValueOnce(new Error('Page unavailable')).mockResolvedValue({ pages: 0, conversations: 0, tagged: 0 });
        const partial = await GET(scheduled('https://example.test/cron?pages=2'));
        expect(await partial.json()).toMatchObject({ failedPages: 1 });
        expect((await GET(scheduled('https://example.test/cron?pages=900'))).status).toBe(200);
        expect(mocks.process).toHaveBeenCalledTimes(3);
    });

    it('returns a failure status when every Page claim fails', async () => {
        mocks.process.mockRejectedValue(new Error('Database unavailable'));
        const response = await GET(scheduled('https://example.test/cron?pages=2'));
        expect(response.status).toBe(500);
        expect(mocks.process).toHaveBeenCalledTimes(2);
    });
});
