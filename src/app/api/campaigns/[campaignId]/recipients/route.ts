import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { getSupabaseAdmin } from '@/lib/supabase';
import { AccessError } from '@/lib/account-security';
import { readShardDetails } from '@/lib/shards/read';
import { PaginatedResponse } from '@/types';
import { CampaignRecipientError, CampaignRecipientErrorRow, normalizeCampaignRecipientErrors } from '@/lib/campaign-errors';

// GET /api/campaigns/[campaignId]/recipients - Get campaign recipients with pagination
export async function GET(
    request: NextRequest,
    { params }: { params: Promise<{ campaignId: string }> }
) {
    try {
        const session = await getServerSession(authOptions);

        if (!session?.user?.id) {
            return NextResponse.json(
                { error: 'Unauthorized', message: 'Please sign in' },
                { status: 401 }
            );
        }

        const { campaignId } = await params;
        const searchParams = request.nextUrl.searchParams;
        const page = Math.max(1, parseInt(searchParams.get('page') || '1') || 1);
        const pageSize = Math.max(1, Math.min(100, parseInt(searchParams.get('pageSize') || '25') || 25));
        const status = searchParams.get('status') || 'failed';

        const supabase = getSupabaseAdmin();

        const { data: campaign } = await supabase
            .from('campaigns')
            .select('page_id, status, recipient_history_purged_at, recurrence, is_loop, started_at')
            .eq('id', campaignId)
            .single();

        if (!campaign) {
            return NextResponse.json(
                { error: 'Not Found', message: 'Campaign not found' },
                { status: 404 }
            );
        }

        const { data: userPage } = await supabase
            .from('user_pages')
            .select('page_id')
            .eq('user_id', session.user.id)
            .eq('page_id', campaign.page_id)
            .single();

        if (!userPage) {
            return NextResponse.json(
                { error: 'Forbidden', message: 'You do not have access to this campaign' },
                { status: 403 }
            );
        }

        const from = (page - 1) * pageSize;
        const to = from + pageSize - 1;
        const source = status === 'failed' ? 'campaign_delivery_failures' : 'campaign_recipients';
        let query = supabase
            .from(source)
            .select(source === 'campaign_delivery_failures'
                ? 'contact_id, error_message, diagnostic, contacts(name, psid)'
                : 'contact_id, error_message, contacts(name, psid)', { count: 'exact' })
            .eq('campaign_id', campaignId);

        if (source === 'campaign_recipients' && status) {
            query = query.eq('status', status === 'processing' ? 'processing' : status);
        }
        if (source === 'campaign_delivery_failures' && !campaign.is_loop && campaign.recurrence === 'daily' && campaign.started_at) {
            query = query.gte('failed_at', campaign.started_at);
        }

        query = query
            .order(source === 'campaign_delivery_failures' ? 'failed_at' : 'created_at', { ascending: false })
            .range(from, to);

        const { data: recipients, error, count } = await query.returns<Array<Omit<CampaignRecipientErrorRow, 'id' | 'status'>>>();

        if (error) throw error;

        const detailed = source === 'campaign_delivery_failures'
            ? await readShardDetails(recipients || [], campaign.page_id, campaignId)
            : recipients;
        const items = normalizeCampaignRecipientErrors((detailed || []).map(recipient => ({
            ...recipient,
            id: recipient.contact_id,
            status,
            error_message: recipient.error_message || (status === 'processing' ? 'Delivery in progress' : 'Queued for delivery')
        })));

        return NextResponse.json({
            items,
            page,
            pageSize,
            total: count || 0,
            archived: status === 'sent' || Boolean(campaign.recipient_history_purged_at),
            archivedAt: campaign.recipient_history_purged_at || null
        } as PaginatedResponse<CampaignRecipientError>);
    } catch (error) {
        if (error instanceof AccessError) return NextResponse.json({ message: error.message }, { status: error.status });
        console.error('Error fetching campaign recipients.');
        return NextResponse.json(
            { error: 'Failed to fetch campaign recipients', message: (error as Error).message },
            { status: 500 }
        );
    }
}
