import { workerAuthorized } from '@/lib/worker-auth';
import { NextResponse } from 'next/server';
import { processOneMessagingAutoTagPage } from '@/lib/messaging-auto-tag-worker';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export async function GET(request: Request) {
    if (!workerAuthorized(request)) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    try {
        const requested = new URL(request.url).searchParams.get('pages');
        if (requested !== '2' && requested !== '3') {
            return NextResponse.json({ success: true, ...await processOneMessagingAutoTagPage() });
        }
        // Each worker still acquires its own Page lease. Finish sibling claims
        // before returning, including when one Page fails.
        const results = await Promise.allSettled(Array.from({ length: Number(requested) }, () => processOneMessagingAutoTagPage()));
        let pages = 0;
        let conversations = 0;
        let tagged = 0;
        let more = false;
        let failedPages = 0;
        for (const result of results) {
            if (result.status === 'rejected') {
                failedPages++;
                continue;
            }
            pages += result.value.pages;
            conversations += result.value.conversations;
            tagged += result.value.tagged;
            more ||= 'more' in result.value && Boolean(result.value.more);
        }
        if (failedPages === results.length) throw new Error('All scheduled auto-tag claims failed');
        return NextResponse.json({ success: true, pages, conversations, tagged, more, failedPages });
    } catch (error) {
        console.error('[MESSAGING_AUTO_TAG] Failed.');
        return NextResponse.json({ error: 'Messaging auto-tag sync failed' }, { status: 500 });
    }
}
