import { NextResponse } from 'next/server';
import { requireSystemAdmin } from '@/lib/require-system-admin';
import { takeAccountRateLimit } from '@/lib/account-auth';
import { accountErrorResponse, AccessError } from '@/lib/account-security';
import { accountRequest } from '@/lib/account-request';
import { getSupabaseAdmin } from '@/lib/supabase';
import { serverShards, shardRpc } from '@/lib/shards/transport.mjs';
import deployment from '../../../../../config/deployment.json';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };

export async function GET() {
    try {
        await requireSystemAdmin();
        await takeAccountRateLimit('system-admin-read', 200, 900);
        const stores = serverShards(deployment.databaseProject);
        const { data, error } = await accountRequest(getSupabaseAdmin().rpc('tokko_shard_progress'));
        if (error && error.code !== 'PGRST202') throw new AccessError(503, 'Database status is unavailable.');
        const primaryLimit = Number(process.env.TOKKO_PRIMARY_LIMIT_MB || 500);
        const primary = { id: 'primary', state: 'active', usedBytes: data?.usedBytes ?? null,
            limitMB: primaryLimit, healthy: true };
        const nodes = await Promise.all(stores.map(async node => {
            const safe = { id: node.id, state: node.state, limitMB: node.limitMB };
            try {
                const status = await shardRpc(node, 'status', {});
                if (status.version !== 1 || !Number.isSafeInteger(status.usedBytes)) throw Error();
                return { ...safe, usedBytes: status.usedBytes, healthy: true };
            } catch { return { ...safe, usedBytes: null, healthy: false }; }
        }));
        // The original progress RPC still measures primary capacity, but its
        // migration counters and registry describe only the old split profiles.
        if (process.env.TOKKO_HORIZONTAL_OWNERS === '1') {
            const status = await accountRequest(getSupabaseAdmin().rpc('tokko_capacity_status')).catch(() => null);
            const reading = status?.data;
            const monitor = !status || status.error ? null :
                typeof reading?.checkedAt === 'string' && Number.isFinite(Date.parse(reading.checkedAt))
                && Number.isInteger(reading.flags) ? {
                    checkedAt: reading.checkedAt, flags: reading.flags,
                    overdue: Date.now() - Date.parse(reading.checkedAt) > 5 * 3600000,
                    recommendation: ['connectivity','expand','busy','review'].includes(reading.recommendation)
                        ? reading.recommendation : null
                } : undefined;
            return NextResponse.json({ nodes: [primary, ...nodes], horizontal: true, monitor }, { headers });
        }
        return NextResponse.json({ nodes: [primary, ...nodes], installed: Boolean(data),
            registered: data?.registered ?? 0, mode: data?.mode ?? 'disabled',
            moved: data?.moved ?? 0, lastRun: data?.lastRun ?? null,
            scanning: data?.scanning ?? false }, { headers });
    } catch (error) {
        return accountErrorResponse(error instanceof AccessError ? error : new AccessError(503, 'Database configuration is unavailable.'));
    }
}
