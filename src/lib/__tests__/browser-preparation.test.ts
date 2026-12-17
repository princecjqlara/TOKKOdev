import { afterEach, expect, it, vi } from 'vitest';
import { gzipSync } from 'node:zlib';
import { assembleExport, preparePhoto } from '../browser-preparation';
import { prepareInBrowser } from '../browser-worker-client';
import { postReviewedCampaign } from '../review-bulk-audience';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
const manifest = () => Response.json({ urls: ['https://storage.test/1', 'https://storage.test/2'],
    expiresAt: new Date(Date.now() + 60000).toISOString() });

it('preserves CSV bytes, BOM and order across plain and gzip chunks without credentials', async () => {
    const first = '\ufeffa,b\r\n';
    const second = '1,"你好"\r\n';
    const fetch = vi.fn().mockResolvedValueOnce(manifest()).mockResolvedValueOnce(new Response(first))
        .mockResolvedValueOnce(new Response(Uint8Array.from(gzipSync(second))));
    vi.stubGlobal('fetch', fetch);
    const blob = await assembleExport('/download');
    expect(new Uint8Array(await blob!.arrayBuffer())).toEqual(new TextEncoder().encode(first + second));
    expect(fetch.mock.calls[1][1]).toMatchObject({ credentials: 'omit', cache: 'no-store', redirect: 'error' });
});

it('never publishes a partial download on an expired signature or broken gzip', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(manifest()).mockResolvedValueOnce(new Response('a'))
        .mockResolvedValueOnce(new Response(null, { status: 403 })).mockResolvedValueOnce(manifest())
        .mockResolvedValueOnce(new Response(new Uint8Array([31, 139, 0])));
    vi.stubGlobal('fetch', fetch);
    expect(await assembleExport('/download')).toBeNull();
    await expect(assembleExport('/download')).rejects.toThrow();
});

it('resizes bounded photos only for substantial savings and releases the bitmap', async () => {
    const close = vi.fn();
    const drawImage = vi.fn();
    vi.stubGlobal('createImageBitmap', async () => ({ width: 4000, height: 3000, close }));
    const smaller = new Blob(['small'], { type: 'image/jpeg' });
    vi.stubGlobal('OffscreenCanvas', class {
        constructor(public width: number, public height: number) {}
        getContext() { return { drawImage }; }
        convertToBlob() { return smaller; }
    });
    const original = new Blob([new Uint8Array([255,216,255,192,0,17,8,11,184,15,160,3])], { type: 'image/jpeg' });
    expect(await preparePhoto(original)).toBe(smaller);
    expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 2560, 1920);
    expect(close).toHaveBeenCalledOnce();
});

it('leaves animated images and oversized JPEG frames alone', async () => {
    const bitmap = vi.fn();
    vi.stubGlobal('createImageBitmap', bitmap);
    const gif = new Blob(['gif'], { type: 'image/gif' });
    const huge = new Blob([new Uint8Array([255,216,255,192,0,17,8,32,0,32,0,3])], { type: 'image/jpeg' });
    expect(await preparePhoto(gif)).toBe(gif);
    expect(await preparePhoto(huge)).toBe(huge);
    expect(bitmap).not.toHaveBeenCalled();
});

it('cancels workers and falls back before the only creation request if a worker stalls', async () => {
    vi.useFakeTimers();
    const terminate = vi.fn();
    vi.stubGlobal('Worker', class { terminate = terminate; postMessage() {} });
    const controller = new AbortController();
    const pending = prepareInBrowser({ kind: 'export', path: '/download' }, controller.signal);
    controller.abort();
    expect(await pending).toBeNull();
    const fetch = vi.fn().mockResolvedValue(Response.json({ success: true }));
    vi.stubGlobal('fetch', fetch);
    const selection = { contactIds: Array.from({ length: 9538 }, (_, i) => 'contact' + i) };
    const created = postReviewedCampaign('/create', { selection }, false);
    await vi.runAllTimersAsync();
    expect((await created)?.ok).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(fetch.mock.calls[0][1].body).selection).toEqual(selection);
    expect(terminate).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
});
