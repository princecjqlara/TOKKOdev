import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET } from './route';

const mocks = vi.hoisted(() => ({ session: vi.fn(), access: vi.fn(), from: vi.fn() }));
vi.mock('@/lib/get-session', () => ({ getSessionFromRequest: mocks.session }));
vi.mock('@/lib/page-access', () => ({ userHasPageAccess: mocks.access }));
vi.mock('@/lib/supabase', () => ({ getSupabaseAdmin: () => ({ from: mocks.from }) }));
const read = () => GET(new NextRequest('http://localhost/api/pages/page/stats'), { params: Promise.resolve({ pageId: 'page' }) });
beforeEach(() => {
    vi.resetAllMocks();
    mocks.session.mockResolvedValue({ user: { id: 'member' } });
    mocks.access.mockResolvedValue(true);
});

describe('dashboard counts', () => {
    it('checks the caller once and requests exact Page counts without rows', async () => {
        const filters: unknown[] = [];
        mocks.from.mockImplementation(table => {
            const query = {
                select(column: string, options: unknown) {
                    expect([column, options]).toEqual(['id', { count: 'exact', head: true }]);
                    return query;
                },
                eq(column: string, value: string) { filters.push([table,column,value]); return query; },
                then(resolve: (result: { count: number; error: null }) => void) { resolve({ count: table === 'tags' ? 0 : 7, error: null }); }
            };
            return query;
        });
        const response = await read();
        expect(mocks.access.mock.calls).toEqual([['member', 'page']]);
        expect(filters).toEqual([['contacts','page_id','page'],['tags','owner_type','page'],
            ['tags','owner_id','page'],['campaigns','page_id','page']]);
        expect(response.headers.get('cache-control')).toBe('private, no-store');
        expect(await response.json()).toEqual({ totalContacts: 7, totalTags: 0, totalCampaigns: 7 });
    });
    it.each([401,403,503])('returns %i before reading counts when access is unavailable', async status => {
        if (status === 401) mocks.session.mockResolvedValue(null);
        if (status === 403) mocks.access.mockResolvedValue(false);
        if (status === 503) mocks.access.mockRejectedValue(new Error('offline'));
        expect((await read()).status).toBe(status);
        expect(mocks.from).not.toHaveBeenCalled();
    });
});
