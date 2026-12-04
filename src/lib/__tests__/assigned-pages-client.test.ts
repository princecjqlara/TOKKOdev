import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadAssignedPages } from '../assigned-pages-client';

afterEach(() => { vi.unstubAllGlobals(); });
describe('concurrent assigned Page reads', () => {
    it('shares one request for the layout and screen, then refreshes subsequent reads', async () => {
        const fetcher = vi.fn().mockImplementation(async () => Response.json({ pages: [{ id: 'page' }] }));
        vi.stubGlobal('fetch', fetcher);
        const signal = new AbortController().signal;
        const [a, b] = await Promise.all([loadAssignedPages('member', signal), loadAssignedPages('member', signal)]);
        expect(a).toEqual(b);
        expect(fetcher).toHaveBeenCalledTimes(1);
        await loadAssignedPages('member', signal);
        expect(fetcher).toHaveBeenCalledTimes(2);
    });
    it('isolates signed-in users', async () => {
        const fetcher = vi.fn().mockImplementation(async () => Response.json({ pages: [] }));
        vi.stubGlobal('fetch', fetcher);
        const signal = new AbortController().signal;
        await Promise.all([loadAssignedPages('parent', signal), loadAssignedPages('member', signal)]);
        expect(fetcher).toHaveBeenCalledTimes(2);
    });
    it('lets one consumer cancel without interrupting the other', async () => {
        let finish!: (response: Response) => void;
        let upstream!: AbortSignal;
        vi.stubGlobal('fetch', vi.fn((_url, options) => { upstream = options.signal; return new Promise<Response>(resolve => { finish = resolve; }); }));
        const left = new AbortController(), right = new AbortController();
        const a = loadAssignedPages('member', left.signal), b = loadAssignedPages('member', right.signal);
        const rejection = expect(a).rejects.toMatchObject({ name: 'AbortError' });
        left.abort();
        await rejection;
        expect(upstream.aborted).toBe(false);
        finish(Response.json({ pages: [] }));
        await expect(b).resolves.toEqual({ pages: [] });
    });
    it('aborts abandoned reads and allows the next request to recover', async () => {
        let upstream!: AbortSignal;
        const fetcher = vi.fn((_url, options) => {
            upstream = options.signal;
            return new Promise<Response>((_resolve, reject) => upstream.addEventListener('abort', () => reject(upstream.reason), { once: true }));
        });
        vi.stubGlobal('fetch', fetcher);
        const controller = new AbortController();
        const failed = expect(loadAssignedPages('member', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
        controller.abort();
        await failed;
        expect(upstream.aborted).toBe(true);
        fetcher.mockImplementation(async () => Response.json({ pages: [] }));
        await expect(loadAssignedPages('member', new AbortController().signal)).resolves.toEqual({ pages: [] });
    });
});
