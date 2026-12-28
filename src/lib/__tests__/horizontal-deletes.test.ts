import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SUPABASE_IN_FILTER_BATCH_SIZE } from '../supabase-pagination';

const mocks = vi.hoisted(() => ({
    getSupabaseAdmin: vi.fn(), session: vi.fn(), activity: vi.fn(), authorize: vi.fn()
}));
vi.mock('@/lib/supabase', () => ({ getSupabaseAdmin: mocks.getSupabaseAdmin }));
vi.mock('@/lib/get-session', () => ({ getSessionFromRequest: mocks.session }));
vi.mock('next-auth', () => ({ getServerSession: mocks.session }));
vi.mock('@/lib/auth', () => ({ authOptions: {} }));
vi.mock('@/lib/page-access', () => ({ assertContactsOnPage: mocks.authorize }));
vi.mock('@/lib/activity-history', () => ({ recordPageActivity: mocks.activity }));

import { DELETE as campaigns } from '../../app/api/campaigns/route';
import { DELETE as contacts } from '../../app/api/pages/[pageId]/contacts/bulk/route';
import { DELETE as tag } from '../../app/api/tags/route';
import { DELETE as tags } from '../../app/api/tags/bulk/route';

const request = (body: object = {}) => new NextRequest('http://localhost/api?id=target', {
    method: 'DELETE', body: JSON.stringify(body)
});
const erase = (contactIds: string[]) => contacts(request({ contactIds }), { params: Promise.resolve({ pageId: 'page' }) });
function fixture(error: { code: string } | null = null, member = true) {
    const deleted: string[] = [];
    const rpc = vi.fn(async (_name: string, args: { p_ids: string[] }) => ({ data: error ? null : args.p_ids.length, error }));
    const from = vi.fn((table: string) => {
        const record = table === 'tags'
            ? { id: 'target', page_id: 'page', owner_id: 'page', owner_type: 'page' }
            : { id: 'target', page_id: 'page' };
        const query = {
            select: () => query, eq: () => query, in: (_: string, ids: string[]) => table === 'contacts'
                ? { eq: () => ({ data: ids.map(id => ({ id })), error: null }) }
                : { data: [record], error: null },
            single: () => ({ data: table === 'user_pages' && !member ? null : record, error: null }),
            delete: () => {
                deleted.push(table);
                return { eq: () => ({ error }), in: () => ({ error, eq: () => ({ error }) }) };
            },
            then: (resolve: (value: unknown) => void) => resolve({ data: [record], error: null })
        };
        return query;
    });
    mocks.getSupabaseAdmin.mockReturnValue({ from, rpc });
    return { deleted, rpc };
}

describe('horizontal deletion boundaries', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv('TOKKO_HORIZONTAL_OWNERS', '1');
        mocks.session.mockResolvedValue({ user: { id: 'actor' } });
    });
    afterEach(() => { vi.unstubAllEnvs(); });

    it('checks Page scope and submits all contacts to one deletion RPC', async () => {
        const { deleted, rpc } = fixture();
        const ids = Array.from({ length: SUPABASE_IN_FILTER_BATCH_SIZE + 1 }, (_, i) => 'contact-' + i);
        expect(await (await erase(ids)).json()).toMatchObject({ deletedCount: ids.length });
        expect(mocks.authorize).toHaveBeenCalledWith(expect.anything(), 'page', ids);
        expect(rpc).toHaveBeenCalledTimes(1);
        expect(rpc).toHaveBeenCalledWith('tokko_horizontal_delete_contacts', { p_page: 'page', p_ids: ids });
        expect(deleted).toEqual([]);
    });
    it('rejects unassigned Pages before any deletion', async () => {
        const { deleted, rpc } = fixture(null, false);
        expect((await erase(['contact'])).status).toBe(403);
        expect((await campaigns(request())).status).toBe(403);
        expect(rpc).not.toHaveBeenCalled();
        expect(deleted).toEqual([]);
    });
    it.each([['23503', 409], ['40001', 503]])('preserves recipients when a guarded deletion yields %s', async (code, status) => {
        const { deleted, rpc } = fixture({ code });
        expect((await erase(['contact'])).status).toBe(status);
        expect((await campaigns(request())).status).toBe(status);
        expect(deleted).toEqual(['campaigns']);
        expect(rpc).toHaveBeenCalledTimes(1);
        expect(mocks.activity).not.toHaveBeenCalled();
    });
    it('lets the shared tag triggers remove links', async () => {
        const { deleted } = fixture();
        expect((await tag(request())).status).toBe(200);
        expect((await tags(request({ tagIds: ['target'] }))).status).toBe(200);
        expect(deleted).toEqual(['tags', 'tags']);
    });
    it('keeps the original contact and campaign paths while disabled', async () => {
        vi.stubEnv('TOKKO_HORIZONTAL_OWNERS', '0');
        const { deleted, rpc } = fixture();
        expect((await erase(['contact'])).status).toBe(200);
        expect((await campaigns(request())).status).toBe(200);
        expect(rpc).not.toHaveBeenCalled();
        expect(deleted).toEqual(['contact_tags', 'campaign_recipients', 'contacts', 'campaign_recipients', 'campaigns']);
    });
});
