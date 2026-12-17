import { NextRequest, NextResponse } from 'next/server';
import { getSessionFromRequest } from '@/lib/get-session';
import { getSupabaseAdmin } from '@/lib/supabase';
import { CONVERSATION_EXPORT_BUCKET } from '@/lib/conversation-export-jobs';
import { userHasPageAccess } from '@/lib/page-access';
import { exportChunkStream } from '@/lib/export-chunk-codec';
import { isExportExpired } from '@/lib/export-retention';
import { MAX_BROWSER_CHUNKS } from '@/lib/export-chunk-reader';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

function safeDownloadFilename(value: string) {
    return value.replace(/[\r\n"\\]/g, '-').slice(0, 180) || 'facebook-conversations.csv';
}

export async function GET(
    request: NextRequest,
    { params }: { params: Promise<{ exportId: string }> }
) {
    const session = await getSessionFromRequest(request);
    const userId = session?.user?.id;
    if (!userId) return NextResponse.json({ message: 'Please sign in.' }, { status: 401 });
    const { exportId } = await params;
    const supabase = getSupabaseAdmin();
    const { data: job, error } = await supabase
        .from('conversation_export_jobs')
        .select('page_id, status, filename, storage_prefix, chunk_count, expires_at')
        .eq('id', exportId)
        .maybeSingle();

    if (error) return NextResponse.json({ message: error.message }, { status: 500 });
    if (!job || !await userHasPageAccess(userId, job.page_id)) {
        return NextResponse.json({ message: 'Export not found.' }, { status: 404 });
    }
    if (job.status !== 'completed') {
        return NextResponse.json({ message: 'This export is not ready to download yet.' }, { status: 409 });
    }
    if (isExportExpired(job.expires_at)) {
        return NextResponse.json({ message: 'This export has expired.' }, { status: 410 });
    }

    const chunkCount = Number(job.chunk_count || 0);
    if (chunkCount === 0) return NextResponse.json({ message: 'The export file is empty.' }, { status: 500 });

    const chunkPath = (index: number) => `${job.storage_prefix}/chunk-${String(index).padStart(6, '0')}.csv`;
    if (new URL(request.url).searchParams.get('manifest') === '1') {
        const headers = { 'Cache-Control': 'private, no-store' };
        const fallback = () => new NextResponse(null, { status: 204, headers });
        const ttl = Math.min(60, Math.floor((Date.parse(job.expires_at) - Date.now()) / 1000) - 5);
        if (ttl < 10 || chunkCount > MAX_BROWSER_CHUNKS || !Number.isSafeInteger(chunkCount) || chunkCount < 1 ||
            !/^[\w-]+\/[\w-]+$/.test(job.storage_prefix) || !job.storage_prefix.endsWith('/' + exportId)) return fallback();
        const paths = Array.from({ length: chunkCount }, (_, index) => chunkPath(index));
        const signed = await supabase.storage.from(CONVERSATION_EXPORT_BUCKET).createSignedUrls(paths, ttl);
        if (signed.error || !signed.data || signed.data.length !== paths.length) return fallback();
        // Storage may return paths in a different order. Never publish partial manifests.
        const byPath = new Map(signed.data.map(item => [item.path, item.error ? null : item.signedUrl]));
        const urls = paths.map(path => byPath.get(path));
        if (urls.some(url => !url) || isExportExpired(job.expires_at)) return fallback();
        return NextResponse.json({ urls, expiresAt: job.expires_at }, { headers });
    }

    let nextChunk = 0;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
            try {
                while (!cancelled) {
                    request.signal.throwIfAborted();
                    if (isExportExpired(job.expires_at)) throw new Error('This export has expired.');
                    if (!reader) {
                        if (nextChunk >= chunkCount) { controller.close(); return; }
                        const chunkIndex = nextChunk++;
                        const path = chunkPath(chunkIndex);
                        const { data, error: downloadError } = await supabase.storage.from(CONVERSATION_EXPORT_BUCKET).download(path);
                        if (downloadError || !data) throw downloadError || new Error(`Missing export chunk ${chunkIndex + 1}.`);
                        reader = (await exportChunkStream(data)).getReader();
                        if (cancelled) { await reader.cancel(); return; }
                    }
                    const result = await reader.read();
                    if (cancelled) return;
                    if (result.done) { reader.releaseLock(); reader = null; continue; }
                    controller.enqueue(result.value);
                    return;
                }
            } catch (streamError) {
                await reader?.cancel().catch(() => {});
                if (!cancelled) controller.error(streamError);
            }
        },
        async cancel() {
            cancelled = true;
            await reader?.cancel();
        }
    });

    return new NextResponse(stream, {
        headers: {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="${safeDownloadFilename(job.filename)}"`,
            'Cache-Control': 'private, no-store'
        }
    });
}
