import { workerAuthorized } from '@/lib/worker-auth';
import { NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;
// Public scheduler endpoint; cleanup remains bounded by the database worker.
export async function GET(request: Request) {
    if (!workerAuthorized(request)) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    try {
    const { data, error } = await getSupabaseAdmin().rpc('tokko_delete_expired_subaccounts', { p_limit: 100 });
    if (error || !data || !Number.isInteger(data.deleted) || !Number.isInteger(data.failed)) return NextResponse.json({ message: 'Subaccount cleanup is temporarily unavailable.' }, { status: 503 });
    return NextResponse.json({ success: data?.failed === 0, ...data }, { status: data?.failed ? 503 : 200 });
    } catch { return NextResponse.json({ message: 'Subaccount cleanup is temporarily unavailable.' }, { status: 503 }); }
}
