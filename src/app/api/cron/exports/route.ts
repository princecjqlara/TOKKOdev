import { NextResponse } from 'next/server';
import { processConversationExportQueue } from '@/lib/conversation-export-jobs';
import { removeExpiredConversationExports } from '@/lib/conversation-export-cleanup';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

export async function GET() {
    try {
        const [cleanup, work] = await Promise.allSettled([
            removeExpiredConversationExports(),
            processConversationExportQueue({ maxBatches: 10, maxDurationMs: 50_000 })
        ]);
        if (cleanup.status === 'rejected') throw cleanup.reason;
        if (work.status === 'rejected') throw work.reason;
        return NextResponse.json({ success: true, processed: work.value.length, ...cleanup.value, results: work.value });
    } catch (error) {
        return NextResponse.json({
            error: 'Export worker failed',
            message: error instanceof Error ? error.message : String(error)
        }, { status: 500 });
    }
}
