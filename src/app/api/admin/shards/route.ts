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

function operations(raw: Record<string, unknown> | undefined) {
    if (typeof raw?.monitoring !== 'boolean') return undefined;
    const time = (v: unknown) => typeof v === 'string' && Number.isFinite(Date.parse(v))
        ? new Date(v).toISOString() : null;
    const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
    const state = (v: unknown) => typeof v === 'string' &&
        ['succeeded', 'success', 'failed', 'running', 'starting'].includes(v) ? v : 'unknown';
    return {
        monitoring: raw.monitoring, backup: time(raw.backup), lastMove: time(raw.lastMove),
        sampled: time(raw.sampled), primaryContacts: count(raw.primaryContacts), db2Contacts: count(raw.db2Contacts),
        primaryRecipients: count(raw.primaryRecipients), db2Recipients: count(raw.db2Recipients),
        scheduler: state(raw.scheduler), maintenance: state(raw.maintenance),
        maintenanceAt: time(raw.maintenanceAt), duration: count(raw.duration),
    };
}

export async function GET() {
    try {
        await requireSystemAdmin();
        await takeAccountRateLimit('system-admin-read', 200, 900);
        const stores = serverShards(deployment.databaseProject);
        const { data, error } = await accountRequest(getSupabaseAdmin().rpc('tokko_shard_progress'));
        if (error && error.code !== 'PGRST202') throw new AccessError(503, 'Database status is unavailable.');
        const primaryLimit = Number(process.env.TOKKO_PRIMARY_LIMIT_MB || 500);
        const primary = { id: 'primary', state: 'active', usedBytes: data?.usedBytes ?? null,
            limitMB: primaryLimit, healthy: Number.isSafeInteger(data?.usedBytes) };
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
            const balance = reading?.balance;
            // Only return aggregate counters and known status values. Never
            // forward an intent, a peer response or arbitrary database text.
            const automation = balance && typeof balance.scheduled === 'boolean'
                && typeof balance.enabled === 'boolean' && typeof balance.pending === 'boolean'
                && Number.isInteger(balance.primary) && balance.primary >= 0
                && Number.isInteger(balance.db2) && balance.db2 >= 0
                && balance.primary + balance.db2 <= 4096 ? {
                    primary: balance.primary, db2: balance.db2,
                    scheduled: balance.scheduled, enabled: balance.enabled, pending: balance.pending,
                    outcome: ['disabled','within_limits','expand','connectivity','no_candidate','busy',
                        'planned','published','interrupted','moved'].includes(balance.outcome) ? balance.outcome : null,
                } : undefined;
            const monitor = !status || status.error ? null :
                typeof reading?.checkedAt === 'string' && Number.isFinite(Date.parse(reading.checkedAt))
                && Number.isInteger(reading.flags) && reading.flags >= 0 && reading.flags <= 7 ? {
                    checkedAt: reading.checkedAt, flags: reading.flags, operations: operations(reading.operations),
                    automation,
                    overdue: Date.now() - Date.parse(reading.checkedAt) > 5 * 3600000,
                    recommendation: ['connectivity','expand','busy','review'].includes(reading.recommendation)
                        ? reading.recommendation : null
                } : undefined;
            const connections = [primary, ...nodes].map(({ healthy, ...node }) => ({ ...node, connected: healthy }));
            return NextResponse.json({ nodes: connections, horizontal: true, monitor }, { headers });
        }
        return NextResponse.json({ nodes: [primary, ...nodes], installed: Boolean(data),
            registered: data?.registered ?? 0, mode: data?.mode ?? 'disabled',
            moved: data?.moved ?? 0, lastRun: data?.lastRun ?? null,
            scanning: data?.scanning ?? false }, { headers });
    } catch (error) {
        return accountErrorResponse(error instanceof AccessError ? error : new AccessError(503, 'Database configuration is unavailable.'));
    }
}
