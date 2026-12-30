'use client';

import { useSession } from 'next-auth/react';
import { useEffect, useRef, useState } from 'react';
import { Users, Tag, MessageSquare, RefreshCw, Clock, ArrowUpRight } from 'lucide-react';
import { Page, Campaign } from '@/types';
import CampaignResults from '@/components/CampaignResults';
import { getCampaignRecoveryUrl } from '@/lib/campaign-recovery';
import { runContactSyncToCompletion } from '@/lib/contact-sync-client';
import { requestWithTimeout } from '@/lib/request-timeout';
import { loadAssignedPages } from '@/lib/assigned-pages-client';
import { campaignPollDelay, nextProgressPoll } from '@/lib/campaign-poll';

interface Stats {
    totalContacts: number;
    totalTags: number;
    totalCampaigns: number;
}

export default function DashboardPage() {
    const { data: session } = useSession();
    const [pages, setPages] = useState<Page[]>([]);
    const [selectedPageId, setSelectedPageId] = useState<string | null>(null);
    const [stats, setStats] = useState<Stats>({
        totalContacts: 0,
        totalTags: 0,
        totalCampaigns: 0
    });
    const [loading, setLoading] = useState(true);
    const [syncing, setSyncing] = useState(false);
    const [pagesError, setPagesError] = useState<string | null>(null);
    const [statsError, setStatsError] = useState<string | null>(null);
    const [latestBulk, setLatestBulk] = useState<Campaign | null>(null);
    const [latestBulkError, setLatestBulkError] = useState<string | null>(null);
    const [reconnectRequired, setReconnectRequired] = useState(false);
    const statsRequest = useRef(0);

    useEffect(() => {
        if (session?.user?.id) void fetchPages();
    }, [session?.user?.id]);

    useEffect(() => {
        if (selectedPageId) {
            void fetchStats(selectedPageId);
        }
    }, [selectedPageId]);

    useEffect(() => {
        if (!selectedPageId || typeof document === 'undefined') return;
        const controller = new AbortController();
        let refreshing = false;
        let nextPollAt = 0;
        let progressPoll: ReturnType<typeof nextProgressPoll> | null = null;
        setLatestBulk(null);
        setLatestBulkError(null);
        const refresh = async () => {
            if (refreshing || document.hidden || controller.signal.aborted) return;
            refreshing = true;
            const startedAt = Date.now();
            try {
                const data = await requestWithTimeout(async signal => {
                    const response = await fetch(`/api/campaigns?pageId=${selectedPageId}&pageSize=1&latestBulk=true&includeCount=false&view=progress`, { signal });
                    if (!response.ok) throw new Error('Latest bulk results could not be refreshed.');
                    return response.json();
                }, 12_000, 'Latest bulk results timed out.', controller.signal);
                if (!controller.signal.aborted) {
                    const latest: Campaign | null = data.items?.[0] || null;
                    setLatestBulk(latest);
                    setLatestBulkError(null);
                    if (latest === null || latest.status === 'completed' || latest.status === 'cancelled') {
                        progressPoll = null;
                        nextPollAt = startedAt + 60_000;
                    } else {
                        progressPoll = nextProgressPoll(progressPoll, JSON.stringify([latest.id, latest.status,
                            latest.total_recipients, latest.sent_count, latest.failed_count, latest.next_attempt_at,
                            latest.scheduled_at]), startedAt, latest.status === 'sending' ? 5_000 : 15_000);
                        nextPollAt = startedAt + campaignPollDelay([latest], progressPoll.interval, startedAt);
                    }
                }
            } catch {
                nextPollAt = startedAt + 15_000;
                if (!controller.signal.aborted) setLatestBulkError('Latest bulk results could not be refreshed. Retrying automatically.');
            } finally { refreshing = false; }
        };
        void refresh();
        const timer = window.setInterval(() => { if (Date.now() >= nextPollAt) void refresh(); }, 5_000);
        window.addEventListener('focus', refresh);
        return () => { controller.abort(); window.clearInterval(timer); window.removeEventListener('focus', refresh); };
    }, [selectedPageId]);

    const fetchPages = async () => {
        setLoading(true);
        try {
            const data = await requestWithTimeout(signal => loadAssignedPages(session?.user?.id, signal),
                12_000, 'Loading assigned Pages timed out.');
            const pageList: Page[] = data.pages || [];
            setPages(pageList);
            setPagesError(null);
            setReconnectRequired(Boolean(data.reconnectRequiredPages?.length));
            if (pageList.length > 0) {
                setSelectedPageId(pageList[0].id);
            }
        } catch (error) {
            console.error('Error fetching pages:', error);
            setPagesError('Your Pages could not be loaded. Please retry.');
        } finally {
            setLoading(false);
        }
    };

    const fetchStats = async (pageId: string) => {
        const request = ++statsRequest.current;
        setStatsError(null);
        try {
            const totals = await requestWithTimeout(async signal => {
                const response = await fetch(`/api/pages/${pageId}/stats`, { signal });
                if (!response.ok) throw new Error('Dashboard totals could not be loaded.');
                return response.json() as Promise<Stats>;
            }, 12_000, 'Loading dashboard totals timed out.');
            if (request === statsRequest.current) setStats(totals);
        } catch (error) {
            console.error('Error fetching stats:', error);
            if (request === statsRequest.current) setStatsError('Dashboard totals could not be loaded. Please retry.');
        }
    };

    const handleSync = async () => {
        if (!selectedPageId) {
            alert('Please select a page first.');
            return;
        }

        if (syncing) return;
        if (pages.find(page => page.id === selectedPageId)?.requiresReconnect) {
            alert('Reconnect this Facebook Page before syncing. Your saved contacts and Page data are still available.');
            return;
        }

        setSyncing(true);

        try {
            const result = await runContactSyncToCompletion(selectedPageId, {
                onProgress: ({ attempt, totalSynced, totalFailed, remainingPsids, cursor }) => {
                    if (remainingPsids.length > 0) {
                        console.warn(`Sync slice ${attempt} finished. Continuing ${remainingPsids.length} remaining contacts automatically.`);
                        return;
                    }

                    if (cursor) {
                        console.log(`Sync slice ${attempt} finished. Continuing with the next Facebook page: ${totalSynced} synced, ${totalFailed} failed.`);
                        return;
                    }

                    console.log(`Sync completed after ${attempt} slice(s): ${totalSynced} synced, ${totalFailed} failed.`);
                }
            });

            if (!result.completed) {
                throw new Error('Sync stopped before Facebook returned the final contacts page.');
            }

            const data = result.data;
            const syncType = data.incremental ? 'Incremental' : 'Full';
            let message = `${syncType} sync complete!\n\nSynced: ${result.totalSynced}\nFailed: ${result.totalFailed}\nTotal: ${data.total || result.totalSynced + result.totalFailed}`;
            if ((data.restored || 0) > 0) {
                message += `\n\nRestored: ${data.restored} previously deleted contacts`;
            }
            message += result.totalFailed > 0 ? '\n\nSome contacts still need attention. Retry Sync to continue.' : '\n\nAll available Messenger folders have been imported.';
            alert(message);
            await fetchStats(selectedPageId);
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Unknown error';
            console.error('Error syncing contacts:', error);
            alert(`Sync failed: ${message}`);
        } finally {
            setSyncing(false);
        }
    };
    if (loading) {
        return (
            <div className="flex items-center justify-center h-64">
                <div className="animate-spin w-8 h-8 border-2 border-black border-t-transparent rounded-full" />
            </div>
        );
    }

    if (pages.length === 0) {
        return (
            <div className="max-w-2xl mx-auto p-8">
                <div className="wireframe-card text-center">
                    <div className="w-20 h-20 border border-black flex items-center justify-center mx-auto mb-6 bg-gray-50">
                        <MessageSquare className="w-10 h-10 text-black" />
                    </div>
                    <h2 className="text-2xl font-bold uppercase mb-3">{pagesError ? 'Unable to load Pages' : reconnectRequired ? 'Reconnect your Facebook Pages' : 'Welcome to Tokko'}</h2>
                    <p className="text-gray-600 mb-8 font-mono text-sm max-w-md mx-auto">
                        {pagesError || (reconnectRequired ? 'Your Pages are still assigned to your account. Reconnect through Facebook to restore syncing and messaging.' : 'Connect your first Facebook Page to get started with contact management and messaging.')}
                    </p>
                    {pagesError ? <button onClick={() => void fetchPages()} className="btn-wireframe">Retry loading Pages</button> : <a href="/dashboard/connect" className="btn-wireframe">{reconnectRequired ? 'Reconnect Facebook Pages' : 'Connect Facebook Page'}</a>}
                </div>
            </div>
        );
    }

    const selectedPage = pages.find((page) => page.id === selectedPageId);

    return (
        <div className="p-6 md:p-8 max-w-[1400px] mx-auto fade-in">
            {/* Header */}
            <div className="flex flex-col md:flex-row md:items-end justify-between gap-6 mb-12">
                <div>
                    <h1 className="text-4xl md:text-5xl font-black uppercase mb-2">Dashboard</h1>
                    <p className="font-mono text-sm text-gray-500 uppercase tracking-widest">
                        Welcome back, {session?.user?.name?.split(' ')[0] || 'User'}
                    </p>
                </div>

                <div className="flex flex-col sm:flex-row gap-4">
                    <div className="flex flex-col">
                        <label className="text-xs font-bold uppercase mb-1">Select Page</label>
                        <select
                            value={selectedPageId || ''}
                            onChange={(e) => setSelectedPageId(e.target.value)}
                            className="h-10 border border-black px-4 bg-white font-mono text-sm focus:outline-none focus:bg-gray-50 min-w-[200px]"
                        >
                            {pages.length === 0 ? (
                                <option value="">No pages available</option>
                            ) : (
                                pages.map((page) => (
                                    <option key={page.id} value={page.id}>
                                        {page.name}
                                    </option>
                                ))
                            )}
                        </select>
                    </div>

                    <div className="flex flex-col">
                        <label className="text-xs font-bold uppercase mb-1">Actions</label>
                        <button
                            onClick={handleSync}
                            disabled={syncing || !selectedPageId || selectedPage?.requiresReconnect}
                            title={selectedPage?.requiresReconnect ? 'Reconnect this Facebook Page before syncing.' : undefined}
                            className="h-10 px-6 border border-black bg-black text-white hover:bg-gray-800 disabled:opacity-50 disabled:cursor-not-allowed font-bold uppercase text-sm flex items-center gap-2"
                        >
                            <RefreshCw className={`w-4 h-4 ${syncing ? 'animate-spin' : ''}`} />
                            {syncing ? 'Syncing...' : 'Sync Data'}
                        </button>
                    </div>
                </div>
            </div>

            {/* Stats Grid */}
            {statsError && <div role="alert" className="border-2 border-black p-4 mb-6"><p>{statsError}</p><button onClick={() => selectedPageId && void fetchStats(selectedPageId)} className="btn-wireframe mt-3">Retry dashboard totals</button></div>}
            {!statsError && <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6 mb-12">
                {/* Stat 1 */}
                <div className="wireframe-card group hover:bg-gray-50 transition-colors">
                    <div className="flex justify-between items-start mb-4">
                        <span className="text-xs font-bold uppercase tracking-widest text-gray-500">Total Contacts</span>
                        <Users className="w-5 h-5" />
                    </div>
                    <div className="text-4xl font-black">{stats.totalContacts.toLocaleString()}</div>
                    <div className="mt-4 pt-4 border-t border-gray-100 flex items-center justify-between text-xs">
                        <span className="font-mono text-gray-400">Database</span>
                        <ArrowUpRight className="w-3 h-3 text-gray-400" />
                    </div>
                </div>

                {/* Stat 2 */}
                <div className="wireframe-card group hover:bg-gray-50 transition-colors">
                    <div className="flex justify-between items-start mb-4">
                        <span className="text-xs font-bold uppercase tracking-widest text-gray-500">Active Tags</span>
                        <Tag className="w-5 h-5" />
                    </div>
                    <div className="text-4xl font-black">{stats.totalTags.toLocaleString()}</div>
                    <div className="mt-4 pt-4 border-t border-gray-100 flex items-center justify-between text-xs">
                        <span className="font-mono text-gray-400">Organization</span>
                        <ArrowUpRight className="w-3 h-3 text-gray-400" />
                    </div>
                </div>

                {/* Stat 3 */}
                <div className="wireframe-card group hover:bg-gray-50 transition-colors">
                    <div className="flex justify-between items-start mb-4">
                        <span className="text-xs font-bold uppercase tracking-widest text-gray-500">Campaigns</span>
                        <MessageSquare className="w-5 h-5" />
                    </div>
                    <div className="text-4xl font-black">{stats.totalCampaigns.toLocaleString()}</div>
                    <div className="mt-4 pt-4 border-t border-gray-100 flex items-center justify-between text-xs">
                        <span className="font-mono text-gray-400">Marketing</span>
                        <ArrowUpRight className="w-3 h-3 text-gray-400" />
                    </div>
                </div>

                {/* Stat 4 */}
                <div className="wireframe-card group hover:bg-gray-50 transition-colors">
                    <div className="flex justify-between items-start mb-4">
                        <span className="text-xs font-bold uppercase tracking-widest text-gray-500">Page Status</span>
                        <Clock className="w-5 h-5" />
                    </div>
                    <div className="text-xl font-bold uppercase truncate">{selectedPage?.requiresReconnect ? 'Reconnect needed' : selectedPage ? 'Connected' : 'Offline'}</div>
                    <div className="mt-auto pt-4 border-t border-gray-100 flex items-center justify-between text-xs">
                        <div className="flex items-center gap-2">
                            <div className={`w-2 h-2 rounded-full ${selectedPage && !selectedPage.requiresReconnect ? 'bg-green-500' : 'bg-amber-600'}`} />
                            <span className="font-mono text-gray-400">{selectedPage?.requiresReconnect ? 'Saved data available' : selectedPage ? 'Live' : 'Error'}</span>
                        </div>
                    </div>
                </div>
            </div>}

            {/* Quick Actions Table */}
            {latestBulkError && <p role="alert" className="mb-4 text-sm text-amber-800">{latestBulkError}</p>}
            {latestBulk?.page_id === selectedPageId && <div className="mb-8 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-lg font-bold">{latestBulk.name}</h3>
                    <a className="text-xs font-bold underline" href={getCampaignRecoveryUrl(latestBulk.id, latestBulk.page_id)}>View campaign and recipient errors</a>
                </div>
                <CampaignResults campaign={latestBulk} title="Latest bulk send" />
            </div>}
            <div className="mb-8">
                <h3 className="text-xl font-bold uppercase mb-6 flex items-center gap-3">
                    <span className="w-2 h-2 bg-black"></span>
                    Quick Actions
                </h3>
                <div className="border border-black bg-white">
                    <div className="grid grid-cols-12 border-b border-black bg-gray-50 text-xs font-bold uppercase tracking-wider">
                        <div className="col-span-4 p-4 border-r border-black">Module</div>
                        <div className="col-span-6 p-4 border-r border-black">Description</div>
                        <div className="col-span-2 p-4 text-center">Action</div>
                    </div>

                    {/* Row 1 */}
                    <div className="grid grid-cols-12 border-b border-black group hover:bg-gray-50 transition-colors">
                        <div className="col-span-4 p-4 border-r border-black flex items-center gap-3 font-bold">
                            <Users className="w-4 h-4" /> Manage Contacts
                        </div>
                        <div className="col-span-6 p-4 border-r border-black font-mono text-sm text-gray-600 flex items-center">
                            View, filter, and manage your page contacts.
                        </div>
                        <div className="col-span-2 p-4 flex items-center justify-center">
                            <a href="/dashboard/contacts" className="text-xs font-bold uppercase underline hover:no-underline">Open</a>
                        </div>
                    </div>

                    {/* Row 2 */}
                    <div className="grid grid-cols-12 border-b border-black group hover:bg-gray-50 transition-colors">
                        <div className="col-span-4 p-4 border-r border-black flex items-center gap-3 font-bold">
                            <Tag className="w-4 h-4" /> Manage Tags
                        </div>
                        <div className="col-span-6 p-4 border-r border-black font-mono text-sm text-gray-600 flex items-center">
                            Create and organize tags for your contacts.
                        </div>
                        <div className="col-span-2 p-4 flex items-center justify-center">
                            <a href="/dashboard/tags" className="text-xs font-bold uppercase underline hover:no-underline">Open</a>
                        </div>
                    </div>

                    {/* Row 3 */}
                    <div className="grid grid-cols-12 group hover:bg-gray-50 transition-colors">
                        <div className="col-span-4 p-4 border-r border-black flex items-center gap-3 font-bold">
                            <MessageSquare className="w-4 h-4" /> Create Campaign
                        </div>
                        <div className="col-span-6 p-4 border-r border-black font-mono text-sm text-gray-600 flex items-center">
                            Send bulk messages to your audience.
                        </div>
                        <div className="col-span-2 p-4 flex items-center justify-center">
                            <a href="/dashboard/campaigns" className="text-xs font-bold uppercase underline hover:no-underline">Open</a>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    );
}
