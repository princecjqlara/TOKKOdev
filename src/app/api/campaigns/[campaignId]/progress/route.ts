import type { NextRequest } from 'next/server';
import { getSessionFromRequest } from '@/lib/get-session';
import { accountErrorResponse } from '@/lib/account-security';
import { getSupabaseAdmin } from '@/lib/supabase';
import { databaseRequest } from '@/lib/database-request';

const headers = { 'Cache-Control': 'private, no-store' };

// Only a saved delivery that already received a queue acknowledgement uses this read.
// 204 lets the existing POST re-check every guard and compete for the atomic lease.
export async function GET(request: NextRequest, { params }: { params: Promise<{ campaignId: string }> }) {
    try {
        const userId = (await getSessionFromRequest(request))?.user?.id;
        if (!userId) return Response.json({ message: 'Please sign in.' }, { status: 401, headers });
        const { campaignId } = await params;
        const { data, error } = await databaseRequest(getSupabaseAdmin().from('campaigns')
            .select('status,is_loop,background_delivery_enabled,sent_count,failed_count,total_recipients,next_attempt_at,pages!inner(campaign_delivery_lease_until,user_pages!inner(user_id))')
            .eq('id', campaignId).eq('pages.user_pages.user_id', userId).maybeSingle());
        if (error) throw error;
        const page = Array.isArray(data?.pages) ? data.pages[0] : data?.pages;
        if (!data || !page?.user_pages?.some((row: { user_id: string }) => row.user_id === userId)) {
            return Response.json({ message: 'Campaign not found.' }, { status: 404, headers });
        }
        const sent = Number(data.sent_count || 0);
        const failed = Number(data.failed_count || 0);
        if (data.status === 'completed') return Response.json({ success: true, sent, failed, remaining: 0 }, { headers });
        if (data.status === 'sending' && data.background_delivery_enabled && !data.is_loop) {
            const retry = Date.parse(data.next_attempt_at || '');
            const lease = Date.parse(page.campaign_delivery_lease_until || '');
            const now = Date.now();
            const next = retry > now ? retry : Math.min(lease, now + 30_000);
            if (next > now) return Response.json({
                success: true, queued: true, partial: true, retryable: true, processed: 0, sent, failed,
                remaining: Math.max(0, Number(data.total_recipients || 0) - sent - failed),
                nextAttemptAt: new Date(next).toISOString()
            }, { headers });
        }
        return new Response(null, { status: 204, headers });
    } catch (error) { return accountErrorResponse(error); }
}
