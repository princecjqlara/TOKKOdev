'use client';

import { useState } from 'react';
import { Database, RefreshCw } from 'lucide-react';

type Status = {
    nodes: { id: string; usedBytes: number | null; limitMB: number; state: string; healthy: boolean }[];
} & ({ horizontal: true } | {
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

    return <details className="border border-black" onToggle={event => {
        if (event.currentTarget.open && !status) void refresh();
    }}>
        <summary className="cursor-pointer p-4 text-sm font-bold">
            <Database className="ml-2 mr-2 inline h-4 w-4" />Database capacity
        </summary>
        <div className="space-y-4 border-t border-gray-200 p-4 text-sm" aria-live="polite">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <p>{!status ? 'Check capacity and connectivity for configured databases.' : status.horizontal
                    ? 'The app uses horizontal routing for contacts and their campaign recipients. These checks measure database capacity and connectivity.'
                    : 'Additional databases can handle contact searches, best hours and delivery failure details. Campaign queues stay on the primary.'}</p>
                <button type="button" className="btn-wireframe text-xs" disabled={busy} onClick={() => void refresh()}>
                    <RefreshCw className="h-3 w-3" />{busy ? 'Checking…' : 'Check again'}
                </button>
            </div>
            {error && <p role="alert">Could not verify database status. Try again.</p>}
            {status && <>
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
                        return <div key={node.id} className="border border-gray-300 p-3">
                            <div className="mb-2 flex justify-between gap-2"><strong>{node.id}</strong>
                                <span>{!node.healthy ? 'Unavailable' : node.state !== 'active' ? node.state :
                                    percent === null ? 'No measurement' : percent >= 85 ? 'High usage' : 'Connected'}</span>
                            </div>
                            {used !== null && percent !== null && <>
                                <div className="h-1.5 overflow-hidden rounded bg-gray-100">
                                    <div className={percent >= 85 ? 'h-full bg-amber-600' : 'h-full bg-emerald-700'}
                                        style={{ width: Math.min(100, percent) + '%' }} />
                                </div>
                                <p className="mt-2 text-xs">{used.toFixed(1)} of {node.limitMB} MB · {percent.toFixed(1)}%</p>
                            </>}
                        </div>;
                    })}
                </div>
                {!status.horizontal && status.lastRun && <p className="text-xs text-gray-600">Last worker check {new Date(status.lastRun).toLocaleString()}</p>}
            </>}
        </div>
    </details>;
}
