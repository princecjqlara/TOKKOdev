import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
    getServerSession: vi.fn(),
    getSupabaseAdmin: vi.fn(),
    sendCampaignById: vi.fn(),
    getPageTemplates: vi.fn()
}));

vi.mock('next-auth', () => ({
    getServerSession: mocks.getServerSession
}));

vi.mock('@/lib/auth', () => ({
    authOptions: {}
}));

vi.mock('@/lib/supabase', () => ({
    getSupabaseAdmin: mocks.getSupabaseAdmin
}));

vi.mock('@/lib/campaign-send', () => ({
    sendCampaignById: mocks.sendCampaignById
}));

vi.mock('@/lib/facebook', () => ({
    getPageTemplates: mocks.getPageTemplates
}));

import { POST } from './route';

function createRequest(body: Record<string, unknown>): NextRequest {
    return new Request('http://localhost:3000/api/pages/page_1/contacts/tracked-bulk-message', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(body)
    }) as NextRequest;
}

function createSupabaseMock() {
    const userPageSingle = vi.fn().mockResolvedValue({
        data: { page_id: 'page_1' },
        error: null
    });
    const userPageEqPage = vi.fn().mockReturnValue({ single: userPageSingle });
    const userPageEqUser = vi.fn().mockReturnValue({ eq: userPageEqPage });
    const userPageSelect = vi.fn().mockReturnValue({ eq: userPageEqUser });

    const contactsIn = vi.fn((column: string, contactIds: string[]) => Promise.resolve({
        data: contactIds.map((id) => ({ id })),
        error: null
    }));
    const contactsNeq = vi.fn().mockReturnValue({ in: contactsIn });
    const contactsNot = vi.fn().mockReturnValue({ neq: contactsNeq });
    const contactsEq = vi.fn().mockReturnValue({ not: contactsNot, in: contactsIn });
    const contactsSelect = vi.fn().mockReturnValue({ eq: contactsEq });

    const campaignSingle = vi.fn().mockResolvedValue({
        data: {
            id: 'campaign_1',
            page_id: 'page_1'
        },
        error: null
    });
    const campaignSelect = vi.fn().mockReturnValue({ single: campaignSingle });
    const campaignsInsert = vi.fn().mockReturnValue({ select: campaignSelect });
    const updateQuery: any = { then: (resolve: (value: unknown) => unknown) => Promise.resolve({ error: null }).then(resolve) };
    updateQuery.eq = vi.fn(() => updateQuery);
    updateQuery.select = vi.fn(() => ({ single: async () => ({ data: { id: 'campaign_1' }, error: null }) }));
    const campaignsUpdate = vi.fn().mockReturnValue(updateQuery);

    const campaignRecipientsInsert = vi.fn().mockResolvedValue({ error: null });
    const rpc = vi.fn().mockResolvedValue({
        data: [{
            campaign_id: 'campaign_atomic_1',
            recipient_count: 161522,
            total_matched: 161522,
            audience_materialized_at: '2026-08-12T15:30:00.000Z'
        }],
        error: null
    });
    const pageSingle = vi.fn().mockResolvedValue({
        data: { fb_page_id: 'fb_page_1', access_token: 'page_token' },
        error: null
    });
    const pageEq = vi.fn().mockReturnValue({ single: pageSingle });
    const pageSelect = vi.fn().mockReturnValue({ eq: pageEq });

    const from = vi.fn((table: string) => {
        if (table === 'tags') return { select: () => ({ in: async (_column: string, ids: string[]) => ({
            data: ids.map(id => ({ id, owner_type: 'page', owner_id: 'page_1', page_id: 'page_1' })), error: null
        }) }) };
        if (table === 'user_pages') {
            return {
                select: userPageSelect
            };
        }

        if (table === 'contacts') {
            return {
                select: contactsSelect
            };
        }

        if (table === 'campaigns') {
            return {
                insert: campaignsInsert,
                update: campaignsUpdate
            };
        }

        if (table === 'campaign_recipients') {
            return {
                insert: campaignRecipientsInsert
            };
        }

        if (table === 'pages') {
            return {
                select: pageSelect
            };
        }

        throw new Error(`Unexpected table: ${table}`);
    });

    return {
        from,
        rpc,
        contactsIn,
        campaignsInsert,
        campaignsUpdate,
        campaignRecipientsInsert
    };
}

function createBestTimeSupabaseMock(remoteToken?: string, fullProfile = false) {
    const userPageSingle = vi.fn().mockResolvedValue({
        data: { page_id: 'page_1' },
        error: null
    });
    const userPageEqPage = vi.fn().mockReturnValue({ single: userPageSingle });
    const userPageEqUser = vi.fn().mockReturnValue({ eq: userPageEqPage });
    const userPageSelect = vi.fn().mockReturnValue({ eq: userPageEqUser });

    const campaignIds = ['campaign_1', 'campaign_2', 'campaign_3'];
    const campaignsInsert = vi.fn((payload: Record<string, unknown>) => {
        const id = campaignIds[campaignsInsert.mock.calls.length - 1];
        return {
            select: () => ({
                single: () => Promise.resolve({
                    data: {
                        id,
                        page_id: payload.page_id,
                        scheduled_at: payload.scheduled_at
                    },
                    error: null
                })
            })
        };
    });

    const campaignRecipientsInsert = vi.fn().mockResolvedValue({ error: null });
    const campaignsUpdateEq = vi.fn().mockResolvedValue({ error: null });
    const campaignsUpdate = vi.fn().mockReturnValue({ eq: campaignsUpdateEq });

    const contactsRows = [
        {
            id: 'contact_1',
            best_contact_hour: 9,
            best_contact_hours: [
                { hour: 9, count: 4 },
                { hour: 14, count: 3 },
                { hour: 20, count: 2 }
            ]
        },
        {
            id: 'contact_2',
            best_contact_hour: 10,
            best_contact_hours: [
                { hour: 10, count: 4 },
                { hour: 16, count: 3 },
                { hour: 21, count: 2 }
            ]
        },
        {
            id: 'contact_3',
            best_contact_hour: 11,
            best_contact_hours: [{ hour: 11, count: 1 }]
        }
    ];

    const createCountResult = (count: number) => Promise.resolve({ count, error: null });

    const from = vi.fn((table: string) => {
        if (table === 'user_pages') {
            return {
                select: userPageSelect
            };
        }

        if (table === 'contacts') {
            return {
                select: (columns: string) => {
                    if (columns.includes('best_contact_hours')) {
                        return {
                            eq: () => ({
                                in: (_column: string, contactIds: string[]) => Promise.resolve({
                                    data: contactsRows.filter((contact) => contactIds.includes(contact.id))
                                        .map(contact => remoteToken && contact.id === 'contact_2'
                                            ? fullProfile ? {id:contact.id,profile_version:remoteToken,best_contact_hour:10,best_contact_hours:null}
                                                : { ...contact, best_contact_hours: '@t1:db2:' + remoteToken } : contact),
                                    error: null
                                })
                            })
                        };
                    }

                    return {
                        eq: () => ({
                            in: async (_column: string, ids: string[]) => ({ data: ids.map(id => ({ id })), error: null }),
                            not: () => ({
                                neq: () => ({
                                    in: (_column: string, contactIds: string[]) => Promise.resolve({
                                        data: contactIds.map((id) => ({ id })),
                                        error: null
                                    })
                                })
                            })
                        })
                    };
                }
            };
        }

        if (table === 'campaigns') {
            return {
                insert: campaignsInsert,
                update: campaignsUpdate,
                select: () => ({
                    eq: () => ({
                        in: () => Promise.resolve({
                            data: campaignIds.map((id) => ({
                                id,
                                page_id: 'page_1',
                                total_recipients: 2,
                                sent_count: 0,
                                failed_count: 0
                            })),
                            error: null
                        })
                    })
                })
            };
        }

        if (table === 'campaign_recipients') {
            return {
                insert: campaignRecipientsInsert,
                select: () => ({
                    in: () => ({
                        in: () => createCountResult(6)
                    })
                })
            };
        }

        throw new Error(`Unexpected table: ${table}`);
    });

    return {
        from,
        campaignsInsert,
        campaignsUpdate,
        campaignRecipientsInsert
    };
}

describe('POST /api/pages/[pageId]/contacts/tracked-bulk-message', () => {
    it('reports an account-service outage without treating the signed-in user as logged out', async () => {
        mocks.getServerSession.mockResolvedValueOnce({ user: {}, authenticationError: 'service_unavailable' });
        const response = await POST(createRequest({ messagePart1: 'Hello' }), { params: Promise.resolve({ pageId: 'page_1' }) });
        expect(response.status).toBe(503);
        expect(mocks.getSupabaseAdmin).not.toHaveBeenCalled();
    });
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useRealTimers();
        mocks.getPageTemplates.mockResolvedValue([]);
        mocks.getServerSession.mockResolvedValue({
            user: {
                id: 'user_1'
            }
        });
        mocks.sendCampaignById.mockResolvedValue({
            status: 200,
            body: {
                success: true,
                sent: 5,
                failed: 0
            },
            success: true,
            sent: 5,
            failed: 0
        });
    });

    it('blocks duplicate select-all submissions before preparing a second queue', async () => {
        vi.stubEnv('TOKKO_HORIZONTAL_OWNERS', '1');
        const db = createSupabaseMock();
        db.rpc.mockResolvedValueOnce({ data: false, error: null });
        mocks.getSupabaseAdmin.mockReturnValue(db);
        const response = await POST(createRequest({
            name: 'Retry', messagePart1: 'Hello', envelopeWrapper: 'none', selection: { mode: 'all' }
        }), { params: Promise.resolve({ pageId: 'page_1' }) });
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ duplicate: true, campaignReady: false });
        expect(db.rpc).toHaveBeenCalledExactlyOnceWith('tokko_reserve_bulk_submission', expect.anything());
        expect(db.campaignsInsert).not.toHaveBeenCalled();
        expect(db.campaignsUpdate).not.toHaveBeenCalled();
    });

    it('allows a no-write audience preview to be confirmed with the same selection', async () => {
        vi.stubEnv('TOKKO_HORIZONTAL_OWNERS', '1');
        const db = createSupabaseMock();
        db.rpc.mockResolvedValueOnce({ data: true })
            .mockResolvedValueOnce({ data: { unavailable_count: 4 } })
            .mockResolvedValueOnce({ data: true })
            .mockResolvedValueOnce({ data: true });
        mocks.getSupabaseAdmin.mockReturnValue(db);
        const input = { messagePart1: 'Hello', envelopeWrapper: 'none', selection: { mode: 'all' }, reviewUnavailable: true };
        const params = Promise.resolve({ pageId: 'page_1' });
        const preview = await POST(createRequest(input), { params });
        expect(await preview.json()).toMatchObject({ code: 'review_unavailable' });
        expect(db.rpc.mock.calls[2][1]).toEqual({ ...db.rpc.mock.calls[0][1], p_release: true });
        expect((await POST(createRequest({ ...input, confirmedUnavailable: 4 }), { params })).status).toBe(200);
        expect(db.rpc.mock.calls[3][1].p_fingerprint).toBe(db.rpc.mock.calls[0][1].p_fingerprint);
        expect(db.campaignsUpdate).toHaveBeenCalledOnce();
    });

    it('preserves and validates the exact approved image template name', async () => {
        const supabase = createSupabaseMock();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getPageTemplates.mockResolvedValue([{
            name: 'idle_salon_image_update_v2',
            language: 'en_US',
            status: 'APPROVED',
            components: [
                { type: 'HEADER', format: 'IMAGE' },
                { type: 'BODY', text: 'Appointment update: {{1}}.' }
            ]
        }]);

        const response = await POST(createRequest({
            messagePart1: 'Your appointment is confirmed',
            envelopeWrapper: 'template',
            templateName: 'idle_salon_image_update_v2',
            templateLanguage: 'en_US',
            templateMediaHeader: { type: 'image', url: 'https://example.com/salon.jpg' },
            selection: { mode: 'specific', contactIds: ['contact_1'] }
        }), {
            params: Promise.resolve({ pageId: 'page_1' })
        });

        expect(response.status).toBe(200);
        expect(mocks.getPageTemplates).toHaveBeenCalledWith('fb_page_1', 'page_token');
        expect(supabase.campaignsInsert).toHaveBeenCalledWith(expect.objectContaining({
            template_name: 'idle_salon_image_update_v2',
            template_language: 'en_US',
            template_media_header: { type: 'image', url: 'https://example.com/salon.jpg' }
        }));
    });

    it('rejects a missing media template before materializing recipients', async () => {
        const supabase = createSupabaseMock();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getPageTemplates.mockResolvedValue([]);

        const response = await POST(createRequest({
            messagePart1: 'Hello',
            envelopeWrapper: 'template',
            templateName: 'general_msg_v1_media_v1',
            templateMediaHeader: { type: 'image', url: 'https://example.com/salon.jpg' },
            selection: { mode: 'specific', contactIds: ['contact_1'] }
        }), {
            params: Promise.resolve({ pageId: 'page_1' })
        });

        expect(response.status).toBe(409);
        expect(supabase.contactsIn).not.toHaveBeenCalled();
        expect(supabase.campaignsInsert).not.toHaveBeenCalled();
    });

    it('rejects forbidden utility parameter characters before campaign setup', async () => {
        const supabase = createSupabaseMock();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);

        const response = await POST(createRequest({
            messagePart1: 'Promo #1 💇',
            envelopeWrapper: 'template',
            templateName: 'idle_salon_image_update_v2',
            templateLanguage: 'en_US',
            templateMediaHeader: { type: 'image', url: 'https://example.com/salon.jpg' },
            selection: { mode: 'specific', contactIds: ['contact_1'] }
        }), {
            params: Promise.resolve({ pageId: 'page_1' })
        });

        const body = await response.json();
        expect(response.status).toBe(400);
        expect(body.message).toContain('Unsupported utility template parameter');
        expect(mocks.getPageTemplates).not.toHaveBeenCalled();
        expect(supabase.contactsIn).not.toHaveBeenCalled();
        expect(supabase.campaignsInsert).not.toHaveBeenCalled();
    });

    it('does not activate or create a queue when an unavailable audience needs review', async () => {
        const supabase = createSupabaseMock();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        supabase.rpc.mockResolvedValueOnce({ data: { unavailable_count: 3 }, error: null });
        const response = await POST(createRequest({
            messagePart1: 'Review', envelopeWrapper: 'none', reviewUnavailable: true,
            selection: { mode: 'all', filters: { search: 'customer' } }
        }), { params: Promise.resolve({ pageId: 'page_1' }) });
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ code: 'review_unavailable', unavailableCount: 3 });
        expect(supabase.rpc).toHaveBeenCalledWith('tokko_review_bulk_campaign',
            expect.objectContaining({ p_page_id: 'page_1', p_search: 'customer', p_confirm_skip: null }));
        expect(supabase.campaignsUpdate).not.toHaveBeenCalled();
        expect(supabase.campaignsInsert).not.toHaveBeenCalled();
    });

    it('creates a select-all campaign atomically without fetching or inserting recipients over PostgREST', async () => {
        const supabase = createSupabaseMock();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);

        const response = await POST(createRequest({
            name: 'Atomic audience',
            messagePart1: 'Hello everyone',
            envelopeWrapper: 'none',
            selection: {
                mode: 'all',
                excludedContactIds: [],
                filters: {
                    search: '',
                    tagIds: [],
                    excludeTagIds: [],
                    dateFrom: '',
                    dateTo: '',
                    dateFilterMode: 'include'
                }
            }
        }), {
            params: Promise.resolve({ pageId: 'page_1' })
        });

        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.campaign).toEqual(expect.objectContaining({
            id: 'campaign_atomic_1',
            status: 'sending',
            background_delivery_enabled: true,
            total_recipients: 161522,
            audience_materialized_at: '2026-08-12T15:30:00.000Z'
        }));
        expect(body.recipients).toBe(161522);
        expect(body.send).toMatchObject({ queued: true, partial: true, remaining: 161522 });
        expect(supabase.campaignsUpdate).toHaveBeenCalledWith(expect.objectContaining({
            status: 'sending', background_delivery_enabled: true
        }));
        expect(supabase.rpc).toHaveBeenCalledWith(
            'create_filtered_tracked_bulk_campaign',
            expect.objectContaining({
                p_page_id: 'page_1',
                p_created_by: 'user_1',
                p_slice_offset: 0,
                p_slice_limit: null
            })
        );
        expect(supabase.contactsIn).not.toHaveBeenCalled();
        expect(supabase.campaignsInsert).not.toHaveBeenCalled();
        expect(supabase.campaignRecipientsInsert).not.toHaveBeenCalled();
    });

    it('keeps a matching new draft out of background delivery', async () => {
        const supabase = createSupabaseMock();
        const query: any = { then: (resolve: (value: unknown) => unknown) =>
            Promise.resolve({ error: { code: 'TK409', message: 'Duplicate' } }).then(resolve) };
        query.eq = () => query;
        supabase.campaignsUpdate.mockReturnValueOnce(query);
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const response = await POST(createRequest({ messagePart1: 'Fixture', envelopeWrapper: 'none', selection: { mode: 'all' } }),
            { params: Promise.resolve({ pageId: 'page_1' }) });
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ campaignId: 'campaign_atomic_1', duplicate: true, campaignReady: false });
        expect(supabase.rpc).toHaveBeenCalledOnce();
    });

    it('returns the real saved campaign when queue activation fails after creation', async () => {
        const supabase = createSupabaseMock();
        const query: any = { then: (resolve: (value: unknown) => unknown) => Promise.resolve({ error: { message: 'Connection failed' } }).then(resolve) };
        query.eq = () => query;
        supabase.campaignsUpdate.mockReturnValueOnce(query);
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const response = await POST(createRequest({ messagePart1: 'Fixture', envelopeWrapper: 'none', selection: { mode: 'all' } }),
            { params: Promise.resolve({ pageId: 'page_1' }) });
        expect(response.status).toBe(500);
        expect(await response.json()).toMatchObject({ campaignId: 'campaign_atomic_1', campaignReady: true,
            recoveryUrl: '/dashboard/campaigns?campaignId=campaign_atomic_1&pageId=page_1' });
        expect(supabase.rpc).toHaveBeenCalledTimes(1);
    });

    it('does not invent a campaign recovery link when creation never succeeded', async () => {
        const supabase = createSupabaseMock();
        supabase.rpc.mockResolvedValueOnce({ data: null, error: { message: 'Connection failed' } } as never);
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const response = await POST(createRequest({ messagePart1: 'Fixture', envelopeWrapper: 'none', selection: { mode: 'all' } }),
            { params: Promise.resolve({ pageId: 'page_1' }) });
        const body = await response.json();
        expect(response.status).toBe(500);
        expect(body).not.toHaveProperty('campaignId');
        expect(body).not.toHaveProperty('recoveryUrl');
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.useRealTimers();
    });

    it('creates a campaign only for the requested manual contact batch', async () => {
        const supabase = createSupabaseMock();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);

        const response = await POST(createRequest({
            name: 'Manual slice',
            messagePart1: 'Hello',
            envelopeWrapper: 'none',
            selection: {
                mode: 'specific',
                contactIds: Array.from({ length: 12 }, (_, index) => `contact_${index + 1}`),
                slice: {
                    limit: 5,
                    batchNumber: 2
                }
            }
        }), {
            params: Promise.resolve({ pageId: 'page_1' })
        });

        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.recipients).toBe(5);
        expect(body.totalMatched).toBe(12);
        expect(body.selectedRange).toEqual({
            batchSize: 5,
            batchNumber: 2,
            start: 6,
            end: 10,
            totalMatched: 12
        });
        expect(supabase.campaignsInsert).toHaveBeenCalledWith(
            expect.objectContaining({
                total_recipients: 5
            })
        );
        expect(supabase.campaignRecipientsInsert).toHaveBeenCalledWith([
            { campaign_id: 'campaign_1', contact_id: 'contact_6', status: 'pending' },
            { campaign_id: 'campaign_1', contact_id: 'contact_7', status: 'pending' },
            { campaign_id: 'campaign_1', contact_id: 'contact_8', status: 'pending' },
            { campaign_id: 'campaign_1', contact_id: 'contact_9', status: 'pending' },
            { campaign_id: 'campaign_1', contact_id: 'contact_10', status: 'pending' }
        ]);
        expect(body.send).toEqual(expect.objectContaining({
            partial: true,
            queued: true,
            sent: 0,
            failed: 0,
            remaining: 5
        }));
        expect(supabase.campaignsUpdate).toHaveBeenCalledWith(expect.objectContaining({
            audience_materialized_at: expect.any(String),
            status: 'sending', background_delivery_enabled: true
        }));
        expect(mocks.sendCampaignById).not.toHaveBeenCalled();
    });

    it('resolves large contact selections in URL-safe query batches', async () => {
        const supabase = createSupabaseMock();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const contactIds = Array.from({ length: 205 }, (_, index) => `contact_${index + 1}`);

        const response = await POST(createRequest({
            name: 'Large selection',
            messagePart1: 'Hello',
            envelopeWrapper: 'none',
            selection: {
                mode: 'specific',
                contactIds
            }
        }), {
            params: Promise.resolve({ pageId: 'page_1' })
        });

        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.recipients).toBe(205);
        expect(supabase.contactsIn).toHaveBeenCalledTimes(6);
        expect(supabase.contactsIn.mock.calls.every(call => call[1].length <= 100)).toBe(true);
    });

    it.each([1, 0])('waits for every owner batch before activating a draft (last batch count %d)', async count => {
        vi.stubEnv('TOKKO_HORIZONTAL_OWNERS', '1');
        const supabase = createSupabaseMock();
        supabase.rpc.mockResolvedValueOnce({ data: true, error: null })
            .mockResolvedValueOnce({ data: true, error: null })
            .mockResolvedValueOnce({ data: 5000, error: null }).mockResolvedValueOnce({ data: count, error: null });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const contactIds = Array.from({ length: 5001 }, (_, i) => 'contact_' + i);
        const response = await POST(createRequest({
            name: 'Explicit audience', messagePart1: 'Hello', envelopeWrapper: 'none',
            selection: { mode: 'specific', contactIds }
        }), { params: Promise.resolve({ pageId: 'page_1' }) });
        expect(supabase.rpc).toHaveBeenCalledTimes(4);
        expect(supabase.rpc).toHaveBeenNthCalledWith(1, 'tokko_horizontal_selection', { p_page: 'page_1', p_ids: contactIds });
        expect(supabase.rpc.mock.calls[1][0]).toBe('tokko_reserve_bulk_submission');
        expect(supabase.rpc.mock.calls[2][1].p_rows).toHaveLength(5000);
        expect(supabase.rpc).toHaveBeenLastCalledWith('tokko_horizontal_enqueue_recipients', {
            p_campaign: 'campaign_1', p_rows: [{ contact_id: 'contact_5000' }]
        });
        expect(supabase.campaignRecipientsInsert).not.toHaveBeenCalled();
        expect(response.status).toBe(count ? 200 : 503);
        expect(supabase.campaignsUpdate).toHaveBeenCalledTimes(count);
        if (!count) expect(await response.json()).toMatchObject({ campaignId: 'campaign_1', campaignReady: false });
        expect(mocks.sendCampaignById).not.toHaveBeenCalled();
    });

    it('materializes very large campaigns in a few large database batches', async () => {
        const supabase = createSupabaseMock();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const contactIds = Array.from({ length: 10001 }, (_, index) => `contact_${index + 1}`);

        const response = await POST(createRequest({
            name: 'Large tracked campaign',
            messagePart1: 'Hello',
            envelopeWrapper: 'none',
            selection: {
                mode: 'specific',
                contactIds
            }
        }), {
            params: Promise.resolve({ pageId: 'page_1' })
        });

        expect(response.status).toBe(200);
        expect(supabase.campaignRecipientsInsert).toHaveBeenCalledTimes(3);
        expect(supabase.campaignRecipientsInsert.mock.calls.map((call) => call[0].length)).toEqual([5000, 5000, 1]);
    });

    it('splits a materialization batch after a database statement timeout', async () => {
        const supabase = createSupabaseMock();
        supabase.campaignRecipientsInsert
            .mockResolvedValueOnce({ error: { message: 'canceling statement due to statement timeout', code: '57014' } })
            .mockResolvedValue({ error: null });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const contactIds = Array.from({ length: 5000 }, (_, index) => `contact_${index + 1}`);

        const response = await POST(createRequest({
            name: 'Adaptive tracked campaign',
            messagePart1: 'Hello',
            envelopeWrapper: 'none',
            selection: {
                mode: 'specific',
                contactIds
            }
        }), {
            params: Promise.resolve({ pageId: 'page_1' })
        });

        expect(response.status).toBe(200);
        expect(supabase.campaignRecipientsInsert.mock.calls.map((call) => call[0].length)).toEqual([5000, 2500, 2500]);
    });

    afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

    it.each(['primary', 'mixed', 'offline', 'full', 'stale', 'wrongPage', 'db2Offline', 'missing'])('schedules best-time campaigns with %s storage', async (storage) => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-07-29T02:00:00.000Z'));
        const token = 't'.repeat(22);
        const fullProfile = ['full','stale','wrongPage','db2Offline','missing'].includes(storage);
        const supabase = createBestTimeSupabaseMock(storage === 'primary' ? undefined : token,fullProfile);
        const profileRows = [{
            version:storage==='stale'?'outdated':token,body:{id:'contact_2',page_id:storage==='wrongPage'?'other':'page_1',
                best_contact_hours:[{hour:10,count:4},{hour:16,count:3},{hour:21,count:2}]}
        }];
        vi.stubEnv('TOKKO_SHARDS', JSON.stringify([{ id: 'db2', project: 'b'.repeat(20),
            key: 'sb_secret_' + 'x'.repeat(30), state: 'active', limitMB: 500 }]));
        const read = vi.fn(async (_url: string, init: RequestInit) => {
            const args = JSON.parse(String(init.body));
            if (storage === 'offline' || storage === 'db2Offline') throw Error('Unavailable');
            if (fullProfile) return Response.json(storage === 'missing' ? [] : profileRows);
            return Response.json([{ token: args.p_tokens[0], contact_id: 'contact_2',
                page_id: args.p_page, campaign_id: null, body: [{hour:10,count:4},{hour:16,count:3},{hour:21,count:2}] }]);
        });
        vi.stubGlobal('fetch', read);
        mocks.getSupabaseAdmin.mockReturnValue(supabase);

        const response = await POST(createRequest({
            name: 'Best time bulk',
            deliveryMode: 'best_time_next_day',
            scheduledMessages: ['First', 'Second', 'Third'],
            templateName: 'general_msg_v1',
            templateLanguage: 'en_US',
            scheduledMessageTemplates: [
                { templateName: 'general_msg_v1', templateLanguage: 'en_US' },
                { templateName: 'general_notice_v1', templateLanguage: 'en_US' },
                { templateName: 'general_alert_v1', templateLanguage: 'en_US' }
            ],
            envelopeWrapper: 'none',
            selection: {
                mode: 'specific',
                contactIds: ['contact_1', 'contact_2', 'contact_3']
            }
        }), {
            params: Promise.resolve({ pageId: 'page_1' })
        });

        const body = await response.json();

        expect(read).toHaveBeenCalledTimes(storage === 'primary' ? 0 : 1);
        if (fullProfile) {
            expect(read.mock.calls[0][0]).toMatch(/\/rpc\/tokko_shard_profiles$/);
            expect(JSON.parse(String(read.mock.calls[0][1].body))).toMatchObject({
                p_node:'db2', p_page:'page_1', p_ids:['contact_2'], p_versions:[token]
            });
        }
        if (['offline','stale','wrongPage','db2Offline','missing'].includes(storage)) {
            expect(response.status).toBe(503);
            expect(supabase.campaignsInsert).not.toHaveBeenCalled();
            expect(supabase.campaignRecipientsInsert).not.toHaveBeenCalled();
            expect(mocks.sendCampaignById).not.toHaveBeenCalled();
            return;
        }
        expect(response.status).toBe(200);
        expect(body.mode).toBe('best_time_next_day');
        expect(body.recipients).toBe(2);
        expect(body.skippedContacts).toBe(1);
        expect(body.status).toEqual(expect.objectContaining({
            total: 6,
            sent: 0,
            failed: 0,
            pending: 6,
            allBestTimesSent: false
        }));
        expect(supabase.campaignsInsert).toHaveBeenCalledTimes(3);
        expect(supabase.campaignsInsert).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({
                scheduled_at: '2026-07-30T01:00:00.000Z',
                template_name: 'general_msg_v1',
                template_language: 'en_US'
            })
        );
        expect(supabase.campaignsInsert).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({
                scheduled_at: '2026-07-30T06:00:00.000Z',
                template_name: 'general_notice_v1',
                template_language: 'en_US'
            })
        );
        expect(supabase.campaignsInsert).toHaveBeenNthCalledWith(
            3,
            expect.objectContaining({
                scheduled_at: '2026-07-30T12:00:00.000Z',
                template_name: 'general_alert_v1',
                template_language: 'en_US'
            })
        );
        expect(supabase.campaignRecipientsInsert).toHaveBeenCalledTimes(3);
        expect(supabase.campaignRecipientsInsert).toHaveBeenNthCalledWith(1, [
            {
                campaign_id: 'campaign_1',
                contact_id: 'contact_1',
                status: 'pending',
                scheduled_at: '2026-07-30T01:00:00.000Z'
            },
            {
                campaign_id: 'campaign_1',
                contact_id: 'contact_2',
                status: 'pending',
                scheduled_at: '2026-07-30T02:00:00.000Z'
            }
        ]);
        expect(mocks.sendCampaignById).not.toHaveBeenCalled();
    });
});
