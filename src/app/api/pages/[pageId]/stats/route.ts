import { traceFunction } from '@/lib/operation-telemetry';
import { NextRequest, NextResponse } from 'next/server';
import { AccessError } from '@/lib/account-security';
import { databaseRequest } from '@/lib/database-request';
import { getSessionFromRequest } from '@/lib/get-session';
import { userHasPageAccess } from '@/lib/page-access';
import { getSupabaseAdmin } from '@/lib/supabase';

async function GETImplementation(request: NextRequest, { params }: { params: Promise<{ pageId: string }> }) {
    try {
        const session = await getSessionFromRequest(request);
        if (!session?.user?.id) throw new AccessError(401, 'Please sign in.');
        const { pageId } = await params;
        if (!await databaseRequest(userHasPageAccess(session.user.id, pageId))) {
            throw new AccessError(403, 'You do not have access to this Page.');
        }

        const db = getSupabaseAdmin();
        const options = { count: 'exact', head: true } as const;
        const totals = await Promise.all([
            databaseRequest(db.from('contacts').select('id', options).eq('page_id', pageId)),
            databaseRequest(db.from('tags').select('id', options).eq('owner_type', 'page').eq('owner_id', pageId)),
            databaseRequest(db.from('campaigns').select('id', options).eq('page_id', pageId))
        ]);
        if (totals.some(result => result.error || result.count == null)) {
            throw new Error('Incomplete dashboard totals');
        }
        const [totalContacts, totalTags, totalCampaigns] = totals.map(result => result.count);
        return NextResponse.json({ totalContacts, totalTags, totalCampaigns }, {
            headers: { 'Cache-Control': 'private, no-store' }
        });
    } catch (error) {
        return NextResponse.json({
            message: error instanceof AccessError ? error.message : 'Dashboard totals are temporarily unavailable.'
        }, { status: error instanceof AccessError ? error.status : 503 });
    }
}

export const GET = traceFunction('dashboard', GETImplementation, r => r.ok ? 1 : 0);
