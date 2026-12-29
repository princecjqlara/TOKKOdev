'use client';

import { useState } from 'react';
import { Database, RefreshCw } from 'lucide-react';

type Status = {
    nodes: { id: string; usedBytes: number | null; limitMB: number; state: string; healthy?: boolean; connected?: boolean }[];
} & ({ horizontal: true; monitor?: {
    checkedAt: string; flags: number; overdue: boolean; recommendation: 'connectivity' | 'expand' | 'busy' | 'review' | null;
    operations?: {
        monitoring: boolean; scheduler: string; maintenance: string; maintenanceAt: string | null;
        duration: number | null; backup: string | null; lastMove: string | null; sampled: string | null;
        primaryContacts: number | null; db2Contacts: number | null;
        primaryRecipients: number | null; db2Recipients: number | null;
    };
    automation?: {
        primary: number; db2: number; scheduled: boolean; enabled: boolean; pending: boolean; outcome: string | null;
    };
} | null } | {
    horizontal?: false;
    installed: boolean; registered: number; lastRun: string | null; moved: number; scanning: boolean; mode: string;
});

export default function ShardStatus() {
    const [status, setStatus] = useState<Status>();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(false);

    async function refresh() {
        if (busy) return;
        setBusy(true);
        setError(false);
        try {
            const response = await fetch('/api/admin/shards', { cache: 'no-store' });
            if (!response.ok) throw Error();
            setStatus(await response.json());
        } catch {
            setError(true);
            setStatus(undefined);
        } finally { setBusy(false); }
    }

    const monitor = status?.horizontal ? status.monitor : null;
    const ops = monitor?.operations;
    const auto = monitor?.automation;
    const date = (v: string | null) => v ? new Date(v).toLocaleString() : 'Unavailable';
    const routed = auto && auto.primary + auto.db2 === 4096 && status?.nodes.length === 2 &&
        status.nodes.every(n => n.connected);
    return <details className="border border-black" onToggle={event => {
        if (event.currentTarget.open && !status) void refresh();
    }}>
        <summary className="cursor-pointer p-4 text-sm font-bold">
            <Database className="ml-2 mr-2 inline h-4 w-4" />Database capacity
        </summary>
        <div className="space-y-4 border-t border-gray-200 p-4 text-sm" aria-live="polite">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <p>{!status ? 'Check capacity and connectivity for configured databases.' : status.horizontal
                    ? 'Each contact and its campaign recipients share a routing bucket.'
                    : 'Additional databases can handle contact searches, best hours and delivery failure details. Campaign queues stay on the primary.'}</p>
                <button type="button" className="btn-wireframe text-xs" disabled={busy} onClick={() => void refresh()}>
                    <RefreshCw className="h-3 w-3" />{busy ? 'Checking…' : 'Check again'}
                </button>
            </div>
            {error && <p role="alert">Could not verify database status. Try again.</p>}
            {status && <>
                {status.horizontal && <div>
                    <p>Supabase evaluates storage every four hours when monitoring is enabled. Moves require 350 MB on one database, a gap over 50 MB and at least 8 MB of reserve after transfer costs.</p>
                    {status.monitor ? <>
                        <p className="text-xs text-gray-600">Last scheduled check {new Date(status.monitor.checkedAt).toLocaleString()}</p>
                        {ops ? <div className="my-3 space-y-1 border-y py-3">
                            <p>Capacity monitoring {ops.monitoring ? 'enabled' : 'disabled'} · Latest job {ops.scheduler}</p>
                            <p>{routed && !monitor?.overdue && monitor?.flags !== undefined && !(monitor.flags & 4)
                                ? 'Automatic routing configured for all 4,096 buckets.' : 'Routing health could not be confirmed.'}</p>
                            <p>Last verified recovery point · {date(ops.backup)}</p>
                            <p>Last completed move · {ops.lastMove ? date(ops.lastMove) : 'None recorded'}</p>
                            <p role={ops.maintenance === 'failed' ? 'alert' : undefined}>
                                Hourly maintenance · {ops.maintenance} · {date(ops.maintenanceAt)}
                                {ops.duration !== null && ' · ' + ops.duration + ' s'}
                            </p>
                            {ops.maintenance === 'failed' && <p>Review the maintenance job and retention backlog.</p>}
                            <p className="text-xs text-gray-600">Owner counts sampled {date(ops.sampled)}</p>
                        </div> : <p>Scheduler, backup and maintenance details unavailable.</p>}
                        {status.monitor.automation ? <>
                            <p>Ready buckets · Primary {status.monitor.automation.primary.toLocaleString()} · DB2 {status.monitor.automation.db2.toLocaleString()}</p>
                            {status.monitor.automation.primary + status.monitor.automation.db2 !== 4096 &&
                                <p role="alert">Some routing buckets are missing or unavailable.</p>}
                            <p>{!status.monitor.automation.scheduled || !status.monitor.automation.enabled
                                ? 'Automatic moves of existing buckets are off.'
                                : status.monitor.automation.pending ? 'Automatic moves enabled. Recovery pending.'
                                : !routed || status.monitor.overdue || ops?.scheduler === 'failed' ? 'Automatic moves enabled. Check scheduler and connections.'
                                : status.monitor.flags === 0 ? 'Automatic moves enabled. Waiting for the storage threshold.'
                                : status.monitor.flags === 3 ? 'Capacity hold. Both databases reached the threshold.'
                                : 'Automatic moves enabled. Check the latest capacity review.'}</p>
                            {status.monitor.automation.pending
                                ? <p role="status">A bucket transfer is awaiting verification.</p>
                                : status.monitor.automation.outcome === 'interrupted'
                                    ? <p role="alert">The last transfer was interrupted. Check the database job history.</p>
                                    : status.monitor.automation.outcome === 'busy' || status.monitor.automation.outcome === 'no_candidate'
                                        ? <p>No safe bucket was available at the last check.</p> : null}
                        </> : <p>Automatic bucket moves could not be verified.</p>}
                        {status.monitor.overdue &&
                            <p role="alert">The scheduled capacity check is overdue.</p>}
                        {status.monitor.flags !== 0 && <p role="alert" className="font-semibold text-amber-800">
                            {(status.monitor.flags & 1) !== 0 && 'Primary reached 350 MB. '}
                            {(status.monitor.flags & 2) !== 0 && 'DB2 reached 350 MB. '}
                            {(status.monitor.flags & 4) !== 0 && 'DB2 could not be measured. '}
                            {status.monitor.flags === 3 ? 'Plan a third database (DB3) before moving more contacts.'
                                : status.monitor.recommendation === 'connectivity' ? 'Check the DB2 connection.'
                                : status.monitor.recommendation === 'busy' ? 'Work was active at the last review. The next check runs automatically.'
                                : status.monitor.recommendation === 'review' ? 'Review the storage gap and available space.'
                                : 'Capacity review pending.'}
                        </p>}
                    </> : <p>{status.monitor === null ? 'Scheduled readings are unavailable.' : 'Waiting for a scheduled reading.'}</p>}
                </div>}
                {status.horizontal ? status.nodes.length === 1 &&
                    <p className="font-semibold text-amber-800">Secondary database capacity monitoring is unavailable.</p>
                : !status.installed || status.nodes.length === 1 ? <p className="font-semibold">
                    {status.registered ? 'Check missing database connections' : 'Primary only'}
                </p> : <p>Mode {status.mode} · {status.registered} registered · {status.moved.toLocaleString()} moves completed · {
                    status.scanning ? 'Existing records pending' : 'No scan in progress'}</p>}
                {!status.horizontal && status.registered !== status.nodes.length - 1 &&
                    <p className="font-semibold text-amber-800">The configured and registered database counts differ. Check registration before moving data.</p>}
                {!status.horizontal && status.installed && status.nodes.length > 1 && status.mode === 'disabled' &&
                    <p className="font-semibold">Sharding is off. New data stays on the primary database.</p>}
                {!status.horizontal && status.installed && ['growth', 'balance'].includes(status.mode) &&
                    !status.nodes.some(node => node.id !== 'primary' && node.state === 'active' && node.healthy) &&
                    <p className="font-semibold text-amber-800">No active secondary database is available for new data.</p>}
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    {status.nodes.map(node => {
                        const used = node.usedBytes === null ? null : node.usedBytes / 1000000;
                        const percent = used === null ? null : used * 100 / node.limitMB;
                        const high = status.horizontal ? used !== null && used >= 350 : percent !== null && percent >= 85;
                        return <div key={node.id} className="border border-gray-300 p-3">
                            <div className="mb-2 flex justify-between gap-2"><strong>{node.id}</strong>
                                <span>{!(node.connected ?? node.healthy) ? 'Unavailable' : node.state !== 'active' ? node.state :
                                    percent === null ? 'No measurement' : high ? 'High usage' : 'Connected'}</span>
                            </div>
                            {used !== null && percent !== null && <>
                                <div className="h-1.5 overflow-hidden rounded bg-gray-100">
                                    <div className={high ? 'h-full bg-amber-600' : 'h-full bg-emerald-700'}
                                        style={{ width: Math.min(100, percent) + '%' }} />
                                </div>
                                <p className="mt-2 text-xs">{used.toFixed(1)} of {node.limitMB} MB · {percent.toFixed(1)}%</p>
                                <p className="text-xs">{Math.max(0, node.limitMB - used).toFixed(1)} MB remaining</p>
                            </>}
                            {ops && (node.id === 'primary' || node.id === 'db2') && <div className="mt-2 text-xs">
                                <p>Contacts · {(node.id === 'primary' ? ops.primaryContacts : ops.db2Contacts)?.toLocaleString() ?? 'Unavailable'}</p>
                                <p>Recipients · {(node.id === 'primary' ? ops.primaryRecipients : ops.db2Recipients)?.toLocaleString() ?? 'Unavailable'}</p>
                            </div>}
                        </div>;
                    })}
                </div>
                {!status.horizontal && status.lastRun && <p className="text-xs text-gray-600">Last worker check {new Date(status.lastRun).toLocaleString()}</p>}
            </>}
        </div>
    </details>;
}
