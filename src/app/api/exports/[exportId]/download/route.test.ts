import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { encodeExportChunk } from '@/lib/export-chunk-codec';

const mocks = vi.hoisted(() => ({
    getSessionFromRequest: vi.fn(),
    getSupabaseAdmin: vi.fn(),
    userHasPageAccess: vi.fn()
}));

vi.mock('@/lib/get-session', () => ({
    getSessionFromRequest: mocks.getSessionFromRequest
}));

vi.mock('@/lib/supabase', () => ({
    getSupabaseAdmin: mocks.getSupabaseAdmin
}));

vi.mock('@/lib/conversation-export-jobs', () => ({
    CONVERSATION_EXPORT_BUCKET: 'conversation-exports'
}));

vi.mock('@/lib/page-access', () => ({
    userHasPageAccess: mocks.userHasPageAccess
}));

import { GET } from './route';

function request() {
    return new Request('http://localhost:3000/api/exports/job_1/download') as unknown as NextRequest;
}

function context() {
    return { params: Promise.resolve({ exportId: 'job_1' }) };
}

function createSupabaseMock(job: Record<string, unknown> | null) {
    const builder: Record<string, any> = {};
    for (const method of ['select', 'eq']) builder[method] = vi.fn(() => builder);
    builder.maybeSingle = vi.fn().mockResolvedValue({
        data: job,
        error: job ? null : { message: 'Not found' }
    });

    const chunks = [
        'pageId,pageName\n"page_1","My Page"',
        '\n"page_1","My Page"'
    ];
    const download = vi.fn(async (path: string) => {
        const index = Number(path.match(/chunk-(\d+)\.csv$/)?.[1]);
        return { data: new Blob([chunks[index]]), error: null };
    });
    const createSignedUrls = vi.fn(async (paths: string[]) => ({
        data: paths.map(path => ({ path, signedUrl: 'https://storage.test/' + path })).reverse()
    }));
    const supabase = {
        from: vi.fn(() => builder),
        storage: { from: vi.fn(() => ({ download, createSignedUrls })) }
    };
    return { supabase, download, createSignedUrls };
}

describe('GET /api/exports/[exportId]/download', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getSessionFromRequest.mockResolvedValue({ user: { id: 'user_1' } });
        mocks.userHasPageAccess.mockResolvedValue(true);
    });

    it('only signs authorized completed files, in order, with a bounded lifetime', async () => {
        const manifest = () => GET(new Request(request().url + '?manifest=1') as NextRequest, context());
        const job = { status: 'completed', page_id: 'p', storage_prefix: 'owner/job_1', chunk_count: 2,
            expires_at: new Date(Date.now() + 40000).toISOString() };
        const { supabase, download, createSignedUrls } = createSupabaseMock(job);
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.userHasPageAccess.mockResolvedValueOnce(false);
        expect((await manifest()).status).toBe(404);
        job.chunk_count = 100;
        expect((await manifest()).status).toBe(204);
        job.chunk_count = 2;
        expect(createSignedUrls).not.toHaveBeenCalled();
        const response = await manifest();
        expect(response.headers.get('cache-control')).toContain('no-store');
        expect((await response.json()).urls).toEqual([
            'https://storage.test/owner/job_1/chunk-000000.csv', 'https://storage.test/owner/job_1/chunk-000001.csv'
        ]);
        expect((createSignedUrls.mock.calls[0] as unknown[])[1]).toBeLessThanOrEqual(35);
        expect(download).not.toHaveBeenCalled();
    });

    it('lets another authorized Page member stream every stored chunk', async () => {
        mocks.getSessionFromRequest.mockResolvedValue({ user: { id: 'user_2' } });
        const { supabase, download } = createSupabaseMock({
            page_id: 'page_1',
            status: 'completed',
            filename: 'my-page-conversations.csv',
            storage_prefix: 'user_1/job_1',
            chunk_count: 2,
            expires_at: new Date(Date.now() + 60_000).toISOString()
        });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);

        const response = await GET(request(), context());

        expect(response.status).toBe(200);
        expect(response.headers.get('content-disposition')).toBe('attachment; filename="my-page-conversations.csv"');
        expect(await response.text()).toBe('pageId,pageName\n"page_1","My Page"\n"page_1","My Page"');
        expect(download).toHaveBeenCalledTimes(2);
        expect(mocks.userHasPageAccess).toHaveBeenCalledWith('user_2', 'page_1');
    });

    it('does not expose an unfinished export', async () => {
        const { supabase, download } = createSupabaseMock({
            page_id: 'page_1', status: 'running', filename: 'file.csv', storage_prefix: 'user_1/job_1',
            chunk_count: 1, expires_at: new Date(Date.now() + 60_000).toISOString()
        });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);

        const response = await GET(request(), context());

        expect(response.status).toBe(409);
        expect(download).not.toHaveBeenCalled();
    });

    it('streams a resumed export containing both legacy CSV and compressed chunks without changing its bytes', async () => {
        const { supabase, download } = createSupabaseMock({
            page_id: 'page_1', status: 'completed', filename: 'file.csv', storage_prefix: 'user_1/job_1',
            chunk_count: 2, expires_at: new Date(Date.now() + 60_000).toISOString()
        });
        const first = 'name,message\n';
        const rest = '"Customer","Salamat 😀 ₱699"\n'.repeat(1000);
        const compressed = await encodeExportChunk(rest);
        expect(compressed.contentType).toBe('application/gzip');
        download.mockImplementation(async path => ({
            data: path.includes('000000') ? new Blob([first]) : new Blob([Uint8Array.from(compressed.body).buffer]), error: null
        }));
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const response = await GET(request(), context());
        expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.from(first + rest));
        expect(response.headers.get('content-disposition')).toBe('attachment; filename="file.csv"');
        expect(download).toHaveBeenCalledTimes(2);
    });

    it('stops fetching stored chunks when the consumer cancels the download', async () => {
        const { supabase, download } = createSupabaseMock({
            page_id: 'page_1', status: 'completed', filename: 'file.csv', storage_prefix: 'user_1/job_1',
            chunk_count: 2, expires_at: new Date(Date.now() + 60_000).toISOString()
        });
        download.mockImplementation(async () => ({ data: new Blob(['x'.repeat(200_000)]), error: null }));
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const response = await GET(request(), context());
        const reader = response.body!.getReader();
        await reader.read();await reader.cancel();
        expect(download).toHaveBeenCalledTimes(1);
    });

    it('does not expose an export from a Page the user cannot access', async () => {
        mocks.userHasPageAccess.mockResolvedValue(false);
        const { supabase, download } = createSupabaseMock({
            page_id: 'page_2', status: 'completed', filename: 'file.csv',
            storage_prefix: 'other_user/job_1', chunk_count: 1,
            expires_at: new Date(Date.now() + 60_000).toISOString()
        });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);

        const response = await GET(request(), context());

        expect(response.status).toBe(404);
        expect(download).not.toHaveBeenCalled();
    });

    it('requires a signed-in user', async () => {
        mocks.getSessionFromRequest.mockResolvedValue(null);

        const response = await GET(request(), context());

        expect(response.status).toBe(401);
        expect(mocks.getSupabaseAdmin).not.toHaveBeenCalled();
    });
});
