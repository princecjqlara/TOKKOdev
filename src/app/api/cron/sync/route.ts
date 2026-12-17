import { workerAuthorized } from '@/lib/worker-auth';
import { NextRequest, NextResponse } from 'next/server';
import { processContactImport } from '@/lib/contact-import';
import { AccessError } from '@/lib/account-security';
import { dispatchScheduledImport } from '@/lib/import-dispatch';

export const dynamic = 'force-dynamic';

// One bounded slice per invocation; the database retains the folder/cursor.
// Subsequent invocations continue instead of rereading the latest five threads.
export async function GET(request: NextRequest) {
    if (!workerAuthorized(request)) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    try {
        const handoff = await dispatchScheduledImport();
        if (handoff !== 'local') {
            if (handoff === 'unknown') console.warn('Import acknowledgement missing. Scheduler will recheck.');
            return NextResponse.json({ success: true, timestamp: new Date().toISOString(), handoff, results: [] });
        }
        return NextResponse.json({ success: true, timestamp: new Date().toISOString(), results: [await processContactImport()] });
    } catch (error) {
        console.error('[CONTACT_IMPORT] Scheduled import failed', { status: error instanceof AccessError ? error.status : 500 });
        return NextResponse.json({ success: false, error: 'Contact import could not continue',
            message: error instanceof AccessError ? error.message : 'Import progress is retained. Retry shortly.' },
            { status: error instanceof AccessError ? error.status : 500 });
    }
}
