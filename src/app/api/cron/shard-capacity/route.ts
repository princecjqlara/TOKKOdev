import { workerAuthorized } from '@/lib/worker-auth';
import { getSupabaseAdmin } from '@/lib/supabase';
import { databaseRequest } from '@/lib/database-request';

export const dynamic = 'force-dynamic';
export const maxDuration = 15;

export async function GET(request: Request) {
    const reply = (status: number) => new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });
    if (!workerAuthorized(request)) return reply(401);
    if (process.env.TOKKO_HORIZONTAL_OWNERS !== '1') return reply(503);
    const query = new URL(request.url).searchParams;
    const check = query.get('check');
    if (query.size !== 1 || !check || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(check)) return reply(400);
    try {
        const { data, error } = await databaseRequest(getSupabaseAdmin().rpc('tokko_review_capacity', { p_check: check }));
        if (error || typeof data !== 'boolean') return reply(503);
        return reply(data ? 204 : 200);
    } catch {
        return reply(503);
    }
}
