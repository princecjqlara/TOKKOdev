import { workerAuthorized } from '@/lib/worker-auth';
import { NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase';
import { processDueFollowUpAutomationSteps } from '@/lib/workflow-automations';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

export async function GET(request: Request) {
    if (!workerAuthorized(request)) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    const startedAt = Date.now();
    try {
        const result = await processDueFollowUpAutomationSteps({ supabase: getSupabaseAdmin(), limit: 10 });
        return NextResponse.json({ success: true, ...result, duration: Date.now() - startedAt });
    } catch (error) {
        console.error('[FOLLOW_UP_AUTOMATION] Scheduled lookup failed', { name: error instanceof Error ? error.name : 'DatabaseError' });
        return NextResponse.json({ success: false, error: 'Follow-up automation cron failed',
            duration: Date.now() - startedAt }, { status: 500 });
    }
}
