import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next-auth/react', () => ({ useSession: () => ({ data: { user: { id: 'member' } } }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/components/Modal', () => ({ default: () => null }));
vi.mock('@/components/Pagination', () => ({ default: () => null }));
import ContactsPage from '../../app/dashboard/contacts/page';
import SevenDayContactsPage from '../../app/dashboard/7-day-contacts/page';

let screen: ReactTestRenderer | undefined;
let pageFailure: string, contactFailure: string, tagFailure: boolean;
const pageSignals: AbortSignal[] = [], contactSignals: AbortSignal[] = [];
const text = () => JSON.stringify(screen!.toJSON());
const button = (label: string) => screen!.root.findAllByType('button').find(b => b.children.includes(label));
const render = async (component: typeof ContactsPage) => { await act(async () => { screen = create(React.createElement(component)); }); };
async function retry(label: string) { const target = button(label);expect(target).toBeDefined();await act(async () => { await target!.props.onClick(); }); }

beforeEach(() => {
    vi.useFakeTimers();
    pageFailure = '';contactFailure = '';tagFailure = false;pageSignals.length = 0;contactSignals.length = 0;
    vi.stubGlobal('React', React);
    vi.stubGlobal('document', { hidden: false });
    vi.stubGlobal('window', { location: { search: '' }, localStorage: { getItem: () => null }, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
        const pages = url.startsWith('/api/pages') && !url.includes('/contacts');
        const contacts = url.includes('/contacts?');
        const failure = pages ? pageFailure : contacts ? contactFailure : '';
        if (pages && options?.signal) pageSignals.push(options.signal);
        if (contacts && options?.signal) contactSignals.push(options.signal);
        if (failure === 'request') return new Promise<Response>(() => {});
        if (failure === 'body') return { ok: true, json: () => new Promise(() => {}) } as Response;
        if (failure === 'http') return Response.json({ message: 'Service temporarily unavailable' }, { status: 503 });
        if (failure === 'malformed') return Response.json({});
        if (pages) return Response.json({ pages: pageFailure === 'empty' ? [] : [{ id: 'page', name: 'Assigned Page' }] });
        if (contacts) return Response.json({ items: [{ id: 'contact', psid: 'test-psid', name: 'Ada Contact', tags: [], last_inbound_at: new Date().toISOString() }], total: url.includes('includeCount=false') ? null : 1 });
        if (url.startsWith('/api/tags')) return tagFailure ? Response.json({}, { status: 503 }) : Response.json({ items: [] });
        return Response.json({ templates: [], items: [] });
    }));
});
afterEach(() => { act(() => screen?.unmount());screen = undefined;vi.useRealTimers();vi.unstubAllGlobals(); });

it('keeps a foreground contact read active when the window regains focus', async () => {
    const normalFetch = vi.mocked(fetch).getMockImplementation()!;
    let finish!: (response: Response) => void;
    vi.mocked(fetch).mockImplementation(async (url, options) => String(url).includes('/contacts?')
        ? new Promise<Response>(resolve => { finish = resolve; }) : normalFetch(url, options));
    await render(ContactsPage);
    const focus = vi.mocked(window.addEventListener).mock.calls.find(([event]) => event === 'focus')![1] as () => void;
    act(() => { focus(); });
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('/contacts?'))).toHaveLength(1);
    await act(async () => { finish(Response.json({ items: [{ id: 'contact', name: 'Ada Contact', tags: [] }], total: 1 })); });
    expect(text()).toContain('Ada Contact');
});

it('clears the previous 7-day audience while an exclusion filter loads', async () => {
    const normalFetch = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, options) => {
        if (String(url).startsWith('/api/tags?')) return Response.json({ items: [{ id: 'tag', name: 'VIP' }] });
        if (String(url).includes('excludeTagIds=tag')) return new Promise<Response>(() => {});
        return normalFetch(url, options);
    });
    await render(SevenDayContactsPage);
    await retry('Select page');
    expect(button('Clear')?.props.disabled).toBe(false);
    const filters = screen!.root.findAllByType('input').filter(input => input.props.type === 'checkbox');
    await act(async () => { filters[1].props.onChange({ target: { checked: true } }); });
    expect(text()).not.toContain('Ada Contact');
    expect(button('Clear')?.props.disabled).toBe(true);
    expect(button('Select page')?.props.disabled).toBe(true);
});

it('clears selected recipients immediately when editing the 7-day search', async () => {
    await render(SevenDayContactsPage);
    await retry('Select page');
    act(() => screen!.root.findByProps({ placeholder: 'Name' }).props.onChange({ target: { value: 'new' } }));
    expect(button('Clear')?.props.disabled).toBe(true);
    expect(button('Select page')?.props.disabled).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('search=new'))).toBe(true);
});

it('stops a bulk action when a later contact ID batch fails', async () => {
    const normalFetch = vi.mocked(fetch).getMockImplementation()!;
    const alert = vi.fn();
    vi.stubGlobal('alert', alert);
    const id = '00000000-0000-4000-8000-000000000001';
    vi.mocked(fetch).mockImplementation(async (url, options) => {
        const path = String(url);
        if (path.includes('view=ids')) return path.includes('afterId=' + id)
            ? Response.json({}, { status: 503 }) : Response.json({ items: [{ id }] });
        if (path.includes('/contacts?')) return Response.json({ items: [{ id, name: 'Ada Contact', tags: [] }], total: 2 });
        return normalFetch(url, options);
    });
    await render(ContactsPage);
    act(() => screen!.root.findByType('thead').findByType('input').props.onChange());
    act(() => screen!.root.findAllByType('button').find(b => b.children.join('') === 'Select all 2 contacts')!.props.onClick());
    await retry('Export Selected (2)');
    expect(alert).toHaveBeenCalledWith('Could not load the full contact selection. Please retry.');
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith('/exports'))).toBe(false);
});

describe.each([['Contacts', ContactsPage], ['7-day contacts', SevenDayContactsPage]] as const)('%s recovery', (_name, component) => {
    it.each(['http', 'request', 'body', 'malformed'])('recovers a failed Page lookup: %s', async failure => {
        pageFailure = failure;
        await render(component);
        if (failure === 'request' || failure === 'body') {
            await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
            expect(pageSignals.every(signal => signal.aborted)).toBe(true);
        }
        expect(button('Retry loading Pages')).toBeDefined();
        expect(text()).not.toContain('No contacts found');
        expect(text()).not.toContain('No contacts currently match');
        pageFailure = '';
        await retry('Retry loading Pages');
        expect(text()).toContain('Ada Contact');
    });

    it('finishes loading with a truthful empty assignment state', async () => {
        pageFailure = 'empty';
        await render(component);
        expect(text()).toContain('No Pages assigned');
        expect(text()).not.toContain('No contacts found');
        expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/contacts?'))).toBe(false);
    });

    it.each(['http', 'request', 'body', 'malformed'])('recovers a failed contact read: %s', async failure => {
        contactFailure = failure;
        await render(component);
        if (failure === 'request' || failure === 'body') {
            const timeout = component === SevenDayContactsPage ? 12_000 : 35_000;
            await act(async () => { await vi.advanceTimersByTimeAsync(timeout - 1); });
            expect(contactSignals.some(signal => !signal.aborted)).toBe(true);
            await act(async () => { await vi.advanceTimersByTimeAsync(1); });
            expect(contactSignals.every(signal => signal.aborted)).toBe(true);
        }
        expect(button('Retry loading contacts')).toBeDefined();
        expect(text()).not.toContain('No contacts found');
        expect(text()).not.toContain('No contacts currently match');
        contactFailure = '';
        await retry('Retry loading contacts');
        expect(text()).toContain('Ada Contact');
        if (component === SevenDayContactsPage) expect(button('Select all 1 matching')?.props.disabled).toBe(false);
    });

    it('keeps a tag-service failure visible while contacts load and allows retry', async () => {
        tagFailure = true;
        await render(component);
        expect(text()).toContain('Ada Contact');
        expect(button('Retry loading tags')).toBeDefined();
        tagFailure = false;
        await retry('Retry loading tags');
        expect(button('Retry loading tags')).toBeUndefined();
    });

    it.each(['contacts', 'tags'])('ignores stale %s from the previously selected Page', async resource => {
        const normalFetch = vi.mocked(fetch).getMockImplementation()!;
        let complete!: (response: Response) => void;
        vi.mocked(fetch).mockImplementation(async (url, options) => {
            const path = String(url);
            if (path === '/api/pages?savedContacts=1') return Response.json({ pages: [{ id: 'page', name: 'First' }, { id: 'other', name: 'Other' }] });
            const oldResource = resource === 'contacts' ? path.startsWith('/api/pages/page/contacts?') : path.startsWith('/api/tags?') && path.includes('pageId=page&');
            if (oldResource) return new Promise<Response>(resolve => { complete = resolve; });
            return normalFetch(url, options);
        });
        await render(component);
        await act(async () => { screen!.root.findAllByType('select')[0].props.onChange({ target: { value: 'other' } }); });
        await act(async () => { complete(Response.json({ items: [{ id: 'old', psid: 'old', name: 'Stale Page data', tags: [] }], total: 1 })); });
        expect(text()).toContain('Ada Contact');
        expect(text()).not.toContain('Stale Page data');
    });
});
