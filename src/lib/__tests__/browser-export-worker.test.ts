import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const directory = { getFileHandle: vi.fn(), removeEntry: vi.fn() };
vi.mock('../browser-export-storage', () => ({ exportDirectory: async () => directory }));

let worker: { onmessage: (e: { data: unknown }) => Promise<void>; postMessage: ReturnType<typeof vi.fn> };
const writer = { write: vi.fn(), abort: vi.fn(), close: vi.fn() };
const request = { userId: 'member', pageId: 'page', contactIds: [] };
function batch(cursor?: string, owner = 'member') {
    return Response.json({ page: { id: 'page', name: 'Page' }, messages: [{ message: 'incoming' }] },
        { headers: { 'X-Export-Owner': owner, 'X-Export-Batch-Complete': String(!cursor),
            ...(cursor ? { 'X-Export-Next-Cursor': cursor } : {}) } });
}
beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    worker = { onmessage: vi.fn(), postMessage: vi.fn() };
    vi.stubGlobal('self', worker);
    vi.stubGlobal('fetch', vi.fn());
    directory.getFileHandle.mockResolvedValue({ createWritable: async () => writer });
    directory.removeEntry.mockResolvedValue(undefined);
    writer.abort.mockResolvedValue(undefined);
    await import('../browser-export-worker');
});
afterEach(() => { vi.unstubAllGlobals(); });
it('assembles all batches in one local file and commits once', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(batch('next')).mockResolvedValueOnce(batch());
    await worker.onmessage({ data: request });
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[1][1]?.body)).cursor).toBe('next');
    expect(writer.write).toHaveBeenCalledTimes(3);
    expect(writer.close).toHaveBeenCalledOnce();
    expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'done' });
});
it('discards partial exports if another account takes over the session', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(batch('next')).mockResolvedValueOnce(batch(undefined, 'other'));
    await worker.onmessage({ data: request });
    expect(writer.abort).toHaveBeenCalledOnce();
    expect(directory.removeEntry).toHaveBeenCalledOnce();
    expect(writer.close).not.toHaveBeenCalled();
    expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'error', message: expect.any(String) });
});
