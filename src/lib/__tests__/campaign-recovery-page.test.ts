import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ session: vi.fn(), delivery: vi.fn() }));
vi.mock('next-auth/react', () => ({ useSession: mocks.session }));
vi.mock('@/lib/campaign-delivery-client', () => ({ runCampaignDelivery: mocks.delivery, formatCampaignRetry: () => '' }));
vi.mock('@/components/Modal', () => ({ default: ({ isOpen, children }: { isOpen: boolean; children: React.ReactNode }) => isOpen ? children : null }));
vi.mock('@/components/Pagination', () => ({ default: () => null }));
import CampaignsPage from '../../app/dashboard/campaigns/page';

let screen: ReactTestRenderer | undefined;
let search: string;
let failListing: boolean;
let saved: any[];
const text = () => JSON.stringify(screen!.toJSON());
const render = async () => { await act(async () => { screen = create(React.createElement(CampaignsPage)); }); };
beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    search = ''; failListing = false; saved = [];
    mocks.session.mockReturnValue({ data: { user: { id: 'user' } } });
    mocks.delivery.mockResolvedValue({ success: true, sent: 1, failed: 0, remaining: 0 });
    vi.stubGlobal('React', React);
    vi.stubGlobal('document', { hidden: false });
    vi.stubGlobal('window', {
        location: { get search() { return search; } }, history: { replaceState: vi.fn() },
        localStorage: { getItem: () => null }, setInterval, clearInterval
    });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (url === '/api/pages') return Response.json({ pages: [{ id: 'first', name: 'First Page' }, { id: 'other', name: 'Other Page' }] });
        if (url.startsWith('/api/campaigns?')) return failListing ? Response.json({ message: 'Service unavailable' }, { status: 503 })
            : Response.json({ items: saved, total: saved.length, page: 1, pageSize: 25 });
        throw new Error(`Unexpected request ${url}`);
    }));
});
afterEach(() => { act(() => screen?.unmount()); screen = undefined; vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('finding and recovering a saved campaign', () => {
    it.each(['immediate', 'scheduled'])('keeps the latest filtered audience and select-all exclusions for %s campaigns', async mode => {
        const baseFetch = vi.mocked(fetch).getMockImplementation()!;
        let finishOlder!: (response: Response) => void;
        let posted: unknown;
        vi.mocked(fetch).mockImplementation(async (url, options) => {
            const path = String(url);
            if (path.includes('/contacts?')) {
                if (path.includes('view=ids')) {
                    expect(path).toContain('tagId=latest');
                    return Response.json({ items: path.includes('afterId=skip') ? [] : [{ id: 'keep' }, { id: 'skip' }] });
                }
                if (path.includes('tagId=old')) return new Promise(resolve => { finishOlder = resolve; });
                return Response.json({ items: [{ id: 'skip', name: 'Skip me' }, { id: 'keep', name: 'Keep me' }], total: 9 });
            }
            if (path.startsWith('/api/tags?')) return Response.json({ items: [{ id: 'old', name: 'Old' }, { id: 'latest', name: 'Latest' }] });
            if (path.includes('templates')) return Response.json({ templates: [] });
            if (path === '/api/campaigns') {
                posted = JSON.parse(String(options?.body));
                return Response.json({ campaign: { id: 'created' } });
            }
            return baseFetch(url, options);
        });
        await render();
        const root = screen!.root;
        const button = (label: string) => root.findAllByType('button').find(b => b.children.includes(label))!;
        await act(async () => { root.findAllByType('select')[0].props.onChange({ target: { value: 'first' } }); });
        await act(async () => { await button('Create').props.onClick(); });
        const filter = root.findAllByType('select').find(s => s.findAllByType('option').some(o => o.children.includes('ALL TAGS')))!;
        act(() => filter.props.onChange({ target: { value: 'old' } }));
        await act(async () => { filter.props.onChange({ target: { value: 'latest' } }); });
        await act(async () => { finishOlder(Response.json({ items: [{ id: 'stale', name: 'Old result' }], total: 1 })); });
        expect(text()).not.toContain('Old result');
        act(() => button('Select All (9)').props.onClick());
        act(() => root.findAllByType('span').find(span => span.children.includes('Skip me'))!.parent!.props.onClick());
        act(() => {
            root.findByProps({ placeholder: 'E.G. SUMMER PROMO' }).props.onChange({ target: { value: 'Test campaign' } });
            root.findByProps({ placeholder: 'TYPE MESSAGE #1 HERE...' }).props.onChange({ target: { value: 'Hello' } });
        });
        if (mode === 'scheduled') {
            act(() => root.findAllByType('p').find(p => p.children.includes('Schedule'))!.parent!.props.onClick());
            act(() => root.findByProps({ type: 'datetime-local' }).props.onChange({ target: { value: '2030-01-01T10:30' } }));
            await act(async () => { await button('Create Scheduled Campaign').props.onClick(); });
            expect(posted).toMatchObject({ selectAll: false, contactIds: ['keep'], scheduledAt: new Date('2030-01-01T10:30').toISOString() });
        } else {
            await act(async () => { await button('Create Campaign').props.onClick(); });
            expect(posted).toMatchObject({ selectAll: true, selectedTagId: 'latest', excludedContactIds: ['skip'], contactIds: [] });
        }
    });
    it('opens all assigned Pages instead of hiding sends behind the first Page', async () => {
        await render();
        const listing = vi.mocked(fetch).mock.calls.find(([url]) => String(url).startsWith('/api/campaigns?'))!;
        expect(new URL(String(listing[0]), 'http://localhost').searchParams.get('pageId')).toBe('');
        expect(text()).toContain('All Pages');
    });

    it('opens the exact campaign on its own Page from a bulk recovery link', async () => {
        search = '?campaignId=saved&pageId=other';
        saved = [{ id: 'saved', page_id: 'other', name: 'Saved bulk send', status: 'draft', total_recipients: 2_000_005, sent_count: 0, failed_count: 0 }];
        await render();
        const listings = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).startsWith('/api/campaigns?'));
        expect(listings.every(([url]) => new URL(String(url), 'http://localhost').searchParams.get('campaignId') === 'saved')).toBe(true);
        expect(text()).toContain('Saved bulk send');
        expect(screen!.root.findAllByType('select')[0].props.value).toBe('other');
    });

    it('waits during a cooldown and checks the compact view on the first due tick', async () => {
        saved = [{ id: 'saved', page_id: 'first', name: 'Active', status: 'sending', sent_count: 0, failed_count: 0,
            total_recipients: 100, next_attempt_at: new Date(Date.now() + 45_000).toISOString() }];
        await render();
        const calls = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('view=progress'));
        await act(async () => { await vi.advanceTimersByTimeAsync(44_999); });
        expect(calls()).toHaveLength(0);
        saved[0].next_attempt_at = null;
        saved[0].sent_count = 10;
        await act(async () => { await vi.advanceTimersByTimeAsync(1); });
        expect(calls()).toHaveLength(1);
        await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
        expect(calls()).toHaveLength(2);
    });

    it('backs off unchanged campaign lists and resumes fast refresh on progress', async () => {
        saved = [{ id: 'saved', page_id: 'first', name: 'Active', status: 'sending',
            total_recipients: 100, sent_count: 1, failed_count: 0 }];
        await render();
        const listings = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).startsWith('/api/campaigns?')).length;
        const tick = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
        const start = listings();
        await tick(5_000);
        expect(listings()).toBe(start + 1);
        await tick(5_000);
        expect(listings()).toBe(start + 1);
        saved[0].sent_count = 10;
        await tick(5_000);
        expect(listings()).toBe(start + 2);
        await tick(5_000);
        expect(listings()).toBe(start + 3);
        Object.assign(document, { hidden: true });
        await tick(60_000);
        expect(listings()).toBe(start + 3);
    });

    it('shows a retryable loading error without claiming there are no campaigns', async () => {
        failListing = true;
        await render();
        expect(text()).toContain('Campaigns could not be loaded');
        expect(text()).not.toContain('No matching campaigns');
        failListing = false;
        await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
        expect(text()).not.toContain('Campaigns could not be loaded');
    });

    it('explains a deleted or inaccessible recovery target without offering to continue it', async () => {
        search = '?campaignId=missing';
        await render();
        expect(text()).toContain('Campaign unavailable');
        expect(text()).not.toContain('Continue Unsent');
        expect(mocks.delivery).not.toHaveBeenCalled();
    });

    it('uses fresh delivery totals without also requesting the same list on every tick', async () => {
        search = '?campaignId=saved&pageId=other';
        saved = [{ id: 'saved', page_id: 'other', name: 'Saved', status: 'sending', background_delivery_enabled: true,
            total_recipients: 500, sent_count: 0, failed_count: 0 }];
        mocks.delivery.mockImplementationOnce(() => new Promise(() => {}));
        await render();
        const report = mocks.delivery.mock.calls[0][1].onProgress;
        const reads = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('view=progress'));
        for (let n = 1; n <= 6; n++) {
            act(() => report({ sent: n, failed: 0, remaining: 500 - n }));
            expect(text()).toContain(`${n} sent, 0 failed`);
            await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
            expect(reads()).toHaveLength(n === 6 ? 1 : 0);
        }
    });

    it('automatically continues an explicitly enabled saved queue when its link opens', async () => {
        search = '?campaignId=saved&pageId=other';
        saved = [{ id: 'saved', page_id: 'other', name: 'Saved bulk send', status: 'sending', background_delivery_enabled: true,
            total_recipients: 2_000_005, sent_count: 500, failed_count: 1 }];
        await render();
        expect(mocks.delivery).toHaveBeenCalledTimes(1);
        expect(mocks.delivery).toHaveBeenCalledWith('saved', expect.objectContaining({ initial: {
            queued: true, sent: 500, failed: 1, remaining: 1_999_504
        } }));
    });
});
