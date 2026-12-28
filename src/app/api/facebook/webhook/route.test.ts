import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
    captureWebhookInquiry: vi.fn().mockResolvedValue(undefined),
    getSupabaseAdmin: vi.fn(),
    verifyWebhookSignature: vi.fn(),
    generateVerifyToken: vi.fn(),
    sendMessage: vi.fn(),
    getUserProfile: vi.fn(),
    getConversationForPsid: vi.fn(),
    handleFollowUpWorkflowContactReply: vi.fn(),
    triggerReplyWorkflowAutomations: vi.fn(),
    stopWorkflowAutomationsFromPageMessage: vi.fn()
}));

vi.mock('@/lib/inquiry-insights', async importOriginal => ({
    ...await importOriginal<typeof import('@/lib/inquiry-insights')>(),
    captureWebhookInquiry: mocks.captureWebhookInquiry
}));

vi.mock('@/lib/supabase', () => ({
    getSupabaseAdmin: mocks.getSupabaseAdmin
}));

vi.mock('@/lib/facebook', () => ({
    verifyWebhookSignature: mocks.verifyWebhookSignature,
    generateVerifyToken: mocks.generateVerifyToken,
    sendMessage: mocks.sendMessage,
    getUserProfile: mocks.getUserProfile,
    getConversationForPsid: mocks.getConversationForPsid
}));

vi.mock('@/lib/placeholders', () => ({
    replaceTemplateVariables: vi.fn((template: string) => template)
}));

vi.mock('@/lib/workflow-automations', () => ({
    handleFollowUpWorkflowContactReply: mocks.handleFollowUpWorkflowContactReply,
    triggerReplyWorkflowAutomations: mocks.triggerReplyWorkflowAutomations,
    stopWorkflowAutomationsFromPageMessage: mocks.stopWorkflowAutomationsFromPageMessage
}));

import { POST } from './route';
import { DATABASE_REQUEST_TIMEOUT_MS } from '@/lib/database-request';

function createWebhookRequest(payload?: Record<string, unknown>): NextRequest {
    const defaultPayload = {
        object: 'page',
        entry: [
            {
                id: 'fb_page_1',
                messaging: [
                    {
                        sender: { id: 'contact_psid_1' },
                        recipient: { id: 'fb_page_1' },
                        timestamp: 1700000000000,
                        message: { mid: 'mid.1', text: 'hello there' }
                    }
                ]
            }
        ]
    };

    return new Request('http://localhost:3000/api/facebook/webhook', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload ?? defaultPayload)
    }) as unknown as NextRequest;
}

function createSupabaseMock(options?: {
    autoTagEnabled?: boolean;
    welcomeConfig?: {
        enabled: boolean;
        message_text: string;
        buttons: Array<{ type: string; text: string; url?: string; payload?: string }>;
    };
    existingContact?: {
        id: string;
        best_contact_hour?: number | null;
        best_contact_confidence?: string;
        name?: string | null;
        profile_pic?: string | null;
        last_inbound_at?: string | null;
        tokko_inquiry_origin_mid?: string | null;
    } | null;
}) {
    const pageSingle = vi.fn().mockResolvedValue({
        data: {
            id: 'page_row_1',
            access_token: 'page_access_token_1',
            messaging_auto_tag_enabled: options?.autoTagEnabled ?? true
        },
        error: null
    });
    const pageEq = vi.fn().mockReturnValue({ maybeSingle: pageSingle });
    const pageSelect = vi.fn().mockReturnValue({ eq: pageEq });

    const existingContactMaybeSingle = vi.fn().mockResolvedValue({
        data: options?.existingContact ?? null,
        error: null
    });
    const existingContactEqPsid = vi.fn().mockReturnValue({ maybeSingle: existingContactMaybeSingle });
    const existingContactEqPage = vi.fn().mockReturnValue({ eq: existingContactEqPsid });
    const contactsSelect = vi.fn().mockReturnValue({ eq: existingContactEqPage });

    const contactsUpsertSingle = vi.fn().mockResolvedValue({
        data: {
            id: 'contact_row_1',
            name: 'Jane Contact'
        },
        error: null
    });
    const contactsUpsertSelect = vi.fn().mockReturnValue({ single: contactsUpsertSingle });
    const contactsUpsert = vi.fn().mockReturnValue({ select: contactsUpsertSelect });

    const contactsUpdateEq = vi.fn().mockResolvedValue({ error: null });
    const contactsUpdate = vi.fn().mockReturnValue({ eq: contactsUpdateEq });
    const tagAssignments = vi.fn().mockResolvedValue({ error: null });
    const tagChain: any = { select: () => tagChain, eq: () => tagChain,
        then: (resolve: any) => Promise.resolve({ data: [
            { id: 'qualified_tag', name: 'Qualified', is_default: true },
            { id: 'converted_tag', name: 'Converted', is_default: true },
            { id: 'lost_tag', name: 'Lost', is_default: true },
            { id: 'negative_tag', name: 'Not Qualified', is_default: true }
        ], error: null }).then(resolve) };

    const welcomeSingle = vi.fn().mockResolvedValue({
        data: options?.welcomeConfig ?? {
            enabled: false,
            message_text: '',
            buttons: []
        },
        error: null
    });
    const welcomeEq = vi.fn().mockReturnValue({ single: welcomeSingle, maybeSingle: welcomeSingle });
    const welcomeSelect = vi.fn().mockReturnValue({ eq: welcomeEq });

    const interactionsInsert = vi.fn().mockResolvedValue({ error: null });
    const interactionsSelectEqFromContact = vi.fn().mockResolvedValue({
        data: [{ hour_of_day: 22 }],
        error: null
    });
    const interactionsSelectEqContact = vi.fn().mockReturnValue({ eq: interactionsSelectEqFromContact });
    const interactionsSelect = vi.fn().mockReturnValue({ eq: interactionsSelectEqContact });

    const from = vi.fn((table: string) => {
        if (table === 'tags') return tagChain;
        if (table === 'contact_tags') return { upsert: tagAssignments };
        if (table === 'pages') {
            return {
                select: pageSelect
            };
        }

        if (table === 'contacts') {
            return {
                select: contactsSelect,
                upsert: contactsUpsert,
                update: contactsUpdate
            };
        }

        if (table === 'welcome_messages') {
            return {
                select: welcomeSelect
            };
        }

        if (table === 'contact_interactions') {
            return {
                insert: interactionsInsert,
                select: interactionsSelect
            };
        }

        throw new Error(`Unexpected table: ${table}`);
    });

    return {
        from,
        rpc: vi.fn().mockResolvedValue({ error: null }),
        pageSingle,
        contactsUpsert,
        contactsUpdate,
        tagAssignments
    };
}

function createSupabaseMockWithFirstInteractionColumnFailure() {
    const pageSingle = vi.fn().mockResolvedValue({
        data: {
            id: 'page_row_1',
            access_token: 'page_access_token_1'
        },
        error: null
    });
    const pageEq = vi.fn().mockReturnValue({ maybeSingle: pageSingle });
    const pageSelect = vi.fn().mockReturnValue({ eq: pageEq });

    const existingContactMaybeSingle = vi.fn().mockResolvedValue({
        data: null,
        error: null
    });
    const existingContactEqPsid = vi.fn().mockReturnValue({ maybeSingle: existingContactMaybeSingle });
    const existingContactEqPage = vi.fn().mockReturnValue({ eq: existingContactEqPsid });
    const contactsSelect = vi.fn().mockReturnValue({ eq: existingContactEqPage });

    const contactsUpsert = vi.fn()
        .mockReturnValueOnce({
            select: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({
                    data: null,
                    error: {
                        message: "Could not find the 'first_interaction_at' column of 'contacts' in the schema cache"
                    }
                })
            })
        })
        .mockReturnValueOnce({
            select: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({
                    data: {
                        id: 'contact_row_2',
                        name: 'Fallback Contact'
                    },
                    error: null
                })
            })
        });

    const contactsUpdateEq = vi.fn().mockResolvedValue({ error: null });
    const contactsUpdate = vi.fn().mockReturnValue({ eq: contactsUpdateEq });

    const welcomeSingle = vi.fn().mockResolvedValue({
        data: {
            enabled: false,
            message_text: '',
            buttons: []
        },
        error: null
    });
    const welcomeEq = vi.fn().mockReturnValue({ single: welcomeSingle, maybeSingle: welcomeSingle });
    const welcomeSelect = vi.fn().mockReturnValue({ eq: welcomeEq });

    const interactionsInsert = vi.fn().mockResolvedValue({ error: null });
    const interactionsSelectEqFromContact = vi.fn().mockResolvedValue({
        data: [{ hour_of_day: 22 }],
        error: null
    });
    const interactionsSelectEqContact = vi.fn().mockReturnValue({ eq: interactionsSelectEqFromContact });
    const interactionsSelect = vi.fn().mockReturnValue({ eq: interactionsSelectEqContact });

    const from = vi.fn((table: string) => {
        if (table === 'pages') {
            return {
                select: pageSelect
            };
        }

        if (table === 'contacts') {
            return {
                select: contactsSelect,
                upsert: contactsUpsert,
                update: contactsUpdate
            };
        }

        if (table === 'welcome_messages') {
            return {
                select: welcomeSelect
            };
        }

        if (table === 'contact_interactions') {
            return {
                insert: interactionsInsert,
                select: interactionsSelect
            };
        }

        throw new Error(`Unexpected table: ${table}`);
    });

    return {
        from,
        rpc: vi.fn().mockResolvedValue({ error: null }),
        contactsUpsert
    };
}

function createSupabaseMockWithGenericUpsertFailure() {
    const pageSingle = vi.fn().mockResolvedValue({
        data: {
            id: 'page_row_1',
            access_token: 'page_access_token_1'
        },
        error: null
    });
    const pageEq = vi.fn().mockReturnValue({ maybeSingle: pageSingle });
    const pageSelect = vi.fn().mockReturnValue({ eq: pageEq });

    const existingContactMaybeSingle = vi.fn().mockResolvedValue({
        data: null,
        error: null
    });
    const existingContactEqPsid = vi.fn().mockReturnValue({ maybeSingle: existingContactMaybeSingle });
    const existingContactEqPage = vi.fn().mockReturnValue({ eq: existingContactEqPsid });
    const contactsSelect = vi.fn().mockReturnValue({ eq: existingContactEqPage });

    const contactsUpsert = vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
            single: vi.fn().mockResolvedValue({
                data: null,
                error: {
                    message: 'insert/update failed due to transient database issue'
                }
            })
        })
    });

    const contactsInsert = vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
            single: vi.fn().mockResolvedValue({
                data: {
                    id: 'contact_row_inserted',
                    name: 'Broken Contact'
                },
                error: null
            })
        })
    });

    const contactsUpdate = vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ error: null }) });

    const from = vi.fn((table: string) => {
        if (table === 'pages') {
            return {
                select: pageSelect
            };
        }

        if (table === 'contacts') {
            return {
                select: contactsSelect,
                upsert: contactsUpsert,
                insert: contactsInsert,
                update: contactsUpdate
            };
        }

        if (table === 'welcome_messages') {
            return {
                select: vi.fn().mockReturnValue({
                    eq: vi.fn().mockReturnValue({
                        single: vi.fn().mockResolvedValue({
                            data: {
                                enabled: false,
                                message_text: '',
                                buttons: []
                            },
                            error: null
                        }),
                        maybeSingle: vi.fn().mockResolvedValue({
                            data: {
                                enabled: false,
                                message_text: '',
                                buttons: []
                            },
                            error: null
                        })
                    })
                })
            };
        }

        if (table === 'contact_interactions') {
            return {
                insert: vi.fn().mockResolvedValue({ error: null }),
                select: vi.fn().mockReturnValue({
                    eq: vi.fn().mockReturnValue({
                        eq: vi.fn().mockResolvedValue({ data: [], error: null })
                    })
                })
            };
        }

        throw new Error(`Unexpected table: ${table}`);
    });

    return {
        from,
        rpc: vi.fn().mockResolvedValue({ error: null }),
        contactsUpsert,
        contactsInsert
    };
}

describe('POST /api/facebook/webhook', () => {
    it('uses the owner contact for inquiries, workflows and hourly statistics', async () => {
        vi.stubEnv('TOKKO_HORIZONTAL_OWNERS', '1');
        const supabase = createSupabaseMock();
        const saved = { id: 'contact_row_1', page_id: 'page_row_1', psid: 'contact_psid_1', name: 'Jane Contact', profile_pic: null };
        mocks.getUserProfile.mockResolvedValueOnce({ name: saved.name });
        supabase.rpc.mockResolvedValueOnce({ data: [saved], error: null });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        expect((await POST(createWebhookRequest())).status).toBe(200);
        expect(supabase.rpc).toHaveBeenCalledWith('tokko_horizontal_upsert_contacts', {
            p_page: saved.page_id, p_ignore_duplicates: false,
            p_rows: [expect.objectContaining({ page_id: saved.page_id, psid: saved.psid, tokko_inquiry_origin_mid: 'mid.1',
                first_interaction_at: new Date(1700000000000).toISOString(), last_inbound_at: new Date(1700000000000).toISOString() })]
        });
        expect(supabase.contactsUpsert).not.toHaveBeenCalled();
        expect(mocks.captureWebhookInquiry).toHaveBeenCalledWith(supabase, saved.page_id, 'fb_page_1', expect.anything(), saved.id, true);
        expect(mocks.handleFollowUpWorkflowContactReply).toHaveBeenCalledWith(expect.objectContaining({
            contact: expect.objectContaining({ id: saved.id, page_id: saved.page_id, psid: saved.psid, name: saved.name })
        }));
        expect(supabase.rpc).toHaveBeenCalledWith('record_inbound_contact_hour', expect.objectContaining({ p_contact: saved.id }));
    });

    it('requests redelivery on owner failure without retrying a legacy upsert or insert', async () => {
        vi.stubEnv('TOKKO_HORIZONTAL_OWNERS', '1');
        const supabase = createSupabaseMockWithGenericUpsertFailure();
        supabase.rpc.mockResolvedValueOnce({ data: null, error: { message: 'first_interaction_at' } });
        mocks.getUserProfile.mockResolvedValueOnce({ name: 'Jane Contact' });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        expect((await POST(createWebhookRequest())).status).toBe(500);
        expect(supabase.rpc).toHaveBeenCalledOnce();
        expect(supabase.contactsUpsert).not.toHaveBeenCalled();
        expect(supabase.contactsInsert).not.toHaveBeenCalled();
        expect(mocks.captureWebhookInquiry).not.toHaveBeenCalled();
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it.each([{ id: 'other' }, { page_id: 'other' }, { psid: 'other' }])('rejects a mismatched owner contact %j', async changed => {
        vi.stubEnv('TOKKO_HORIZONTAL_OWNERS', '1');
        const contact = { id: 'contact_row_1', page_id: 'page_row_1', psid: 'contact_psid_1', name: 'Jane Contact', profile_pic: null };
        const supabase = createSupabaseMock({ existingContact: contact });
        supabase.rpc.mockResolvedValueOnce({ data: [{ ...contact, ...changed }], error: null });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        expect((await POST(createWebhookRequest())).status).toBe(500);
        expect(supabase.rpc).toHaveBeenCalledOnce();
        expect(mocks.captureWebhookInquiry).not.toHaveBeenCalled();
        expect(mocks.handleFollowUpWorkflowContactReply).not.toHaveBeenCalled();
    });

    it('records an inbound interaction and recalculates the contact hour in one request', async () => {
        const supabase = createSupabaseMock({ existingContact: { id: 'contact_row_1', name: 'Jane Contact' } });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        expect((await POST(createWebhookRequest())).status).toBe(200);
        expect(supabase.rpc).toHaveBeenCalledWith('record_inbound_contact_hour', {
            p_page: 'page_row_1', p_contact: 'contact_row_1', p_at: new Date(1700000000000).toISOString()
        });
        expect(supabase.from).not.toHaveBeenCalledWith('contact_interactions');
    });

    it('captures an existing contact as a returning inquiry after resolving its Page', async () => {
        const supabase = createSupabaseMock({ existingContact: { id: 'contact_row_1', name: 'Jane Contact' } });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const response = await POST(createWebhookRequest());
        expect(response.status).toBe(200);
        expect(mocks.captureWebhookInquiry).toHaveBeenCalledWith(supabase, 'page_row_1', 'fb_page_1', expect.objectContaining({ message: { mid: 'mid.1', text: 'hello there' } }), 'contact_row_1', false);
    });

    it('requests a webhook retry when inquiry storage fails instead of losing source evidence', async () => {
        mocks.getSupabaseAdmin.mockReturnValue(createSupabaseMock({ existingContact: { id: 'contact_row_1', name: 'Jane Contact' } }));
        mocks.captureWebhookInquiry.mockRejectedValueOnce({ code: 'DATABASE_TIMEOUT' });
        const response = await POST(createWebhookRequest());
        expect(response.status).toBe(500);
        expect(mocks.captureWebhookInquiry).toHaveBeenCalledTimes(1);
    });

    it('retains new-contact classification on a retried creation message', async () => {
        const supabase = createSupabaseMock({ existingContact: { id: 'contact_row_1', name: 'Jane Contact', tokko_inquiry_origin_mid: 'mid.1' } });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        expect((await POST(createWebhookRequest())).status).toBe(200);
        expect(mocks.captureWebhookInquiry).toHaveBeenCalledWith(supabase, 'page_row_1', 'fb_page_1', expect.anything(), 'contact_row_1', true);
    });

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.captureWebhookInquiry.mockResolvedValue(undefined);
        vi.stubEnv('NODE_ENV', 'test');
        vi.stubEnv('FACEBOOK_APP_SECRET', 'fixture');
        mocks.verifyWebhookSignature.mockReturnValue(true);
        mocks.handleFollowUpWorkflowContactReply.mockResolvedValue({
            checked: 0,
            scheduled: 0,
            continued: 0,
            reset: 0,
            sent: 0,
            stopped: 0,
            completed: 0,
            skipped: 0,
            errors: 0
        });
        mocks.triggerReplyWorkflowAutomations.mockResolvedValue({
            checked: 0,
            sent: 0,
            stopped: 0,
            skipped: 0,
            errors: 0
        });
        mocks.stopWorkflowAutomationsFromPageMessage.mockResolvedValue({
            checked: 0,
            stopped: 0,
            skipped: 0
        });
        mocks.getConversationForPsid.mockResolvedValue(null);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    function pageEcho(text: string) {
        return createWebhookRequest({ object: 'page', entry: [{ id: 'fb_page_1', messaging: [{
            sender: { id: 'fb_page_1' }, recipient: { id: 'contact_psid_1' }, timestamp: 1700000000000,
            message: { mid: 'system_event', is_echo: true, text }
        }] }] });
    }

    it('bounds echo batches, separates recipients and retries a failed group with the original IDs', async () => {
        mocks.getSupabaseAdmin.mockReturnValue(createSupabaseMock());
        const messaging = Array.from({ length: 102 }, (_, index) => ({
            sender: { id: 'fb_page_1' }, recipient: { id: index === 101 ? 'other' : 'person' },
            timestamp: 1770000000000, message: { mid: String(index) }
        }));
        const request = () => createWebhookRequest({ object: 'page', entry: [{ id: 'fb_page_1', messaging }] });
        mocks.captureWebhookInquiry.mockRejectedValueOnce({ code: 'DATABASE_TIMEOUT' });
        expect((await POST(request())).status).toBe(500);
        expect((await POST(request())).status).toBe(200);
        const batches = mocks.captureWebhookInquiry.mock.calls.map(call => call[3]);
        expect(batches.map(batch => batch.length)).toEqual([100,1,1,100,1,1]);
        expect(batches.slice(3)).toEqual(batches.slice(0,3));
        expect(batches.slice(0,3).flat()).toEqual(messaging);
    });

    it.each([
        ['Lead stage set to Qualified', 'qualified_tag'],
        ['Lead stage set to Converted', 'converted_tag'],
        ['Lead stage set to Lost', 'lost_tag'],
        ['Lead stage set to Unqualified', 'negative_tag'],
        ['You created an order for PHP 699. View: fb-pma://payments/orderdetails/?invoice_id=12345', 'converted_tag']
    ])('applies Messenger lead/order tags immediately from a Page echo: %s', async (text, tagId) => {
        const supabase = createSupabaseMock({ existingContact: { id: 'contact_row_1', last_inbound_at: new Date().toISOString() } });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);

        const response = await POST(pageEcho(text));

        expect(response.status).toBe(200);
        expect(supabase.tagAssignments).toHaveBeenCalledWith([{ contact_id: 'contact_row_1', tag_id: tagId }],
            { onConflict: 'contact_id,tag_id', ignoreDuplicates: true });
        expect(supabase.contactsUpsert).not.toHaveBeenCalled();
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it('returns failure when an echo tag write fails so Facebook can retry', async () => {
        const supabase = createSupabaseMock({ existingContact: { id: 'contact_row_1', last_inbound_at: new Date().toISOString() } });
        supabase.tagAssignments.mockResolvedValue({ error: { code: '08000', message: 'Connection failed' } });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);

        expect((await POST(pageEcho('Lead stage set to Qualified'))).status).toBe(500);
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it('respects a disabled Page auto-tag setting for echoes', async () => {
        const supabase = createSupabaseMock({ autoTagEnabled: false });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);

        expect((await POST(pageEcho('Lead stage set to Qualified'))).status).toBe(200);
        expect(supabase.tagAssignments).not.toHaveBeenCalled();
    });

    it('does not auto-tag or extend an expired inbound window from an outbound stage echo', async () => {
        const supabase = createSupabaseMock({ existingContact: { id: 'contact_row_1',
            last_inbound_at: new Date(Date.now() - 8 * 86400000).toISOString() } });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        expect((await POST(pageEcho('Lead stage set to Lost'))).status).toBe(200);
        expect(supabase.tagAssignments).not.toHaveBeenCalled();
        expect(supabase.contactsUpsert).not.toHaveBeenCalled();
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it('stops before database access when production signature verification is unavailable', async () => {
        vi.stubEnv('NODE_ENV', 'production');
        vi.stubEnv('FACEBOOK_APP_SECRET', '');
        expect((await POST(createWebhookRequest())).status).toBe(503);
        expect(mocks.getSupabaseAdmin).not.toHaveBeenCalled();
    });

    it('reports the HTTP status for gateway errors without a message and requests a retry', async () => {
        const supabase = createSupabaseMock();
        supabase.pageSingle.mockResolvedValueOnce({ data: null, error: { error: 'upstream unavailable' }, status: 521 });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
        const response = await POST(createWebhookRequest());
        expect(response.status).toBe(503);
        expect(response.headers.get('Retry-After')).toBe('5');
        expect((await POST(createWebhookRequest())).status).toBe(503);
        expect(supabase.pageSingle).toHaveBeenCalledOnce();
        expect(JSON.stringify(logged.mock.calls)).not.toContain('fb_page_1');
        expect(logged).toHaveBeenCalledWith(expect.stringContaining('Failed to fetch page by fb_page_id'), expect.objectContaining({
            status: 521
        }));
        expect(supabase.contactsUpsert).not.toHaveBeenCalled();
        expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it('bounds a stalled Page lookup and keeps the delivery eligible for Facebook retry', async () => {
        vi.useFakeTimers();
        const supabase = createSupabaseMock();
        supabase.pageSingle.mockImplementationOnce(() => new Promise(() => {}));
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
        const pending = POST(createWebhookRequest());
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(DATABASE_REQUEST_TIMEOUT_MS);
        const response = await pending;
        expect(response.status).toBe(503);
        expect(response.headers.get('Retry-After')).toBe('5');
        expect(JSON.stringify(logged.mock.calls)).not.toContain('fb_page_1');
        expect(logged).toHaveBeenCalledWith(expect.stringContaining('Failed to fetch page by fb_page_id'), expect.objectContaining({
            code: 'DATABASE_TIMEOUT'
        }));
        expect(supabase.contactsUpsert).not.toHaveBeenCalled();
        const deferred = await POST(createWebhookRequest());
        expect(deferred.status).toBe(503);
        expect(deferred.headers.get('Retry-After')).toBe('5');
        expect(supabase.pageSingle).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(5000);
        expect((await POST(pageEcho('ordinary reply'))).status).toBe(200);
        expect(supabase.pageSingle).toHaveBeenCalledTimes(2);
    });

    it('shares a pending Page read across concurrent deliveries and fetches fresh data on retry', async () => {
        const supabase = createSupabaseMock();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        let finish!: (value: any) => void;
        supabase.pageSingle.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const attempts = [POST(createWebhookRequest()), POST(createWebhookRequest())];
        await vi.waitFor(() => expect(supabase.pageSingle).toHaveBeenCalledOnce());
        finish({ data: null, error: { code: 'PGRST116' }, status: 406 });
        expect((await Promise.all(attempts)).map(result => result.status)).toEqual([500, 500]);
        expect(supabase.pageSingle).toHaveBeenCalledOnce();
        const retry = await POST(pageEcho('ordinary reply'));
        expect(retry.status).toBe(200);
        expect(supabase.pageSingle).toHaveBeenCalledTimes(2);
    });

    it('does not acknowledge a delivery whose Page record is absent', async () => {
        vi.useFakeTimers();
        const supabase = createSupabaseMock();
        supabase.pageSingle.mockResolvedValueOnce({ data: null, error: null });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const response = await POST(createWebhookRequest());
        expect(response.status).toBe(503);
        expect(response.headers.get('Retry-After')).toBe('60');
        expect(await response.json()).toMatchObject({ error: 'WEBHOOK_PAGE_NOT_CONNECTED' });
        expect(supabase.contactsUpsert).not.toHaveBeenCalled();
        expect((await POST(createWebhookRequest())).status).toBe(503);
        expect(supabase.pageSingle).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(59_999);
        expect((await POST(createWebhookRequest())).status).toBe(503);
        expect(supabase.pageSingle).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1);
        expect((await POST(pageEcho('ordinary reply'))).status).toBe(200);
        expect(supabase.pageSingle).toHaveBeenCalledTimes(2);
    });

    it('defers remaining Pages in a multi-entry delivery after a gateway outage', async () => {
        const supabase = createSupabaseMock();
        supabase.pageSingle.mockResolvedValue({ data: null, error: { code: 'PGRST000' }, status: 503 });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const entry = ['one', 'one', 'two', 'two'].map(id => ({ id, messaging: [{ sender: { id: 'sender' } }] }));
        expect((await POST(createWebhookRequest({ object: 'page', entry }))).status).toBe(503);
        expect(supabase.pageSingle).toHaveBeenCalledOnce();
    });

    it('creates new contacts and enriches profile from Facebook on first inbound message', async () => {
        const supabase = createSupabaseMock();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({
            id: 'contact_psid_1',
            name: 'Jane Contact',
            profile_pic: 'https://example.com/jane.jpg'
        });

        const response = await POST(createWebhookRequest());
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.success).toBe(true);
        expect(mocks.getUserProfile).toHaveBeenCalledWith(
            'contact_psid_1',
            'page_access_token_1',
            { timeoutMs: 2500 }
        );

        expect(supabase.contactsUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                page_id: 'page_row_1',
                psid: 'contact_psid_1',
                name: 'Jane Contact',
                profile_pic: 'https://example.com/jane.jpg'
            }),
            {
                onConflict: 'page_id,psid'
            }
        );
    });

    it('refreshes existing contacts that are missing names', async () => {
        const supabase = createSupabaseMock({
            existingContact: {
                id: 'contact_row_1',
                name: null,
                profile_pic: null
            }
        });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({
            id: 'contact_psid_1',
            name: 'Recovered Contact Name',
            profile_pic: 'https://example.com/recovered.jpg'
        });

        const response = await POST(createWebhookRequest());
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.success).toBe(true);
        expect(mocks.getUserProfile).toHaveBeenCalledWith(
            'contact_psid_1',
            'page_access_token_1',
            { timeoutMs: 2500 }
        );

        expect(supabase.contactsUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                page_id: 'page_row_1',
                psid: 'contact_psid_1',
                name: 'Recovered Contact Name',
                profile_pic: 'https://example.com/recovered.jpg'
            }),
            {
                onConflict: 'page_id,psid'
            }
        );
    });

    it('refreshes existing contacts that still have placeholder Unknown Name values', async () => {
        const supabase = createSupabaseMock({
            existingContact: {
                id: 'contact_row_1',
                name: 'Unknown Name',
                profile_pic: null
            }
        });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({
            id: 'contact_psid_1',
            name: 'Recovered Contact Name',
            profile_pic: 'https://example.com/recovered.jpg'
        });

        const response = await POST(createWebhookRequest());
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.success).toBe(true);
        expect(mocks.getUserProfile).toHaveBeenCalledWith(
            'contact_psid_1',
            'page_access_token_1',
            { timeoutMs: 2500 }
        );

        const payload = supabase.contactsUpsert.mock.calls[0][0] as Record<string, unknown>;
        expect(payload.name).toBe('Recovered Contact Name');
        expect(payload.profile_pic).toBe('https://example.com/recovered.jpg');
    });

    it('clears existing Messenger Contact placeholders when no real name is available', async () => {
        const supabase = createSupabaseMock({
            existingContact: {
                id: 'contact_row_1',
                name: 'MESSENGER CONTACT',
                profile_pic: null
            }
        });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({
            id: 'contact_psid_1',
            name: 'MESSENGER CONTACT',
            profile_pic: 'https://example.com/recovered.jpg'
        });

        const response = await POST(createWebhookRequest());
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.success).toBe(true);

        const payload = supabase.contactsUpsert.mock.calls[0][0] as Record<string, unknown>;
        expect(payload.name).toBeNull();
        expect(payload.profile_pic).toBe('https://example.com/recovered.jpg');
    });

    it('uses webhook sender names when profile lookup only returns Messenger Contact', async () => {
        const supabase = createSupabaseMock({
            existingContact: {
                id: 'contact_row_1',
                name: null,
                profile_pic: null
            }
        });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({
            id: 'contact_psid_1',
            name: 'Messenger Contact',
            profile_pic: 'https://example.com/recovered.jpg'
        });

        const response = await POST(createWebhookRequest({
            object: 'page',
            entry: [
                {
                    id: 'fb_page_1',
                    messaging: [
                        {
                            sender: { id: 'contact_psid_1', name: 'Real Sender Name' },
                            recipient: { id: 'fb_page_1' },
                            timestamp: 1700000000000,
                            message: { mid: 'mid.1', text: 'hello there' }
                        }
                    ]
                }
            ]
        }));

        expect(response.status).toBe(200);
        const payload = supabase.contactsUpsert.mock.calls[0][0] as Record<string, unknown>;
        expect(payload.name).toBe('Real Sender Name');
        expect(payload.profile_pic).toBe('https://example.com/recovered.jpg');
    });

    it('immediately uses the conversation participant name when profile lookup has no usable name', async () => {
        const supabase = createSupabaseMock({
            existingContact: {
                id: 'contact_row_1',
                name: null,
                profile_pic: null
            }
        });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({
            id: 'contact_psid_1',
            name: 'Messenger Contact'
        });
        mocks.getConversationForPsid.mockResolvedValue({
            id: 'conversation_1',
            participants: {
                data: [
                    { id: 'fb_page_1', name: 'Business Page' },
                    { id: 'contact_psid_1', name: 'Immediate Real Name' }
                ]
            },
            messages: { data: [] }
        });

        const response = await POST(createWebhookRequest());

        expect(response.status).toBe(200);
        expect(mocks.getConversationForPsid).toHaveBeenCalledWith(
            'fb_page_1',
            'contact_psid_1',
            'page_access_token_1',
            { throwOnError: true, timeoutMs: 2500 }
        );
        const payload = supabase.contactsUpsert.mock.calls[0][0] as Record<string, unknown>;
        expect(payload.name).toBe('Immediate Real Name');
    });

    it('does not persist placeholder UNKNOWN name values from profile fetch', async () => {
        const supabase = createSupabaseMock({
            existingContact: {
                id: 'contact_row_1',
                name: null,
                profile_pic: null
            }
        });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({
            id: 'contact_psid_1',
            name: 'UNKNOWN',
            profile_pic: 'https://example.com/recovered.jpg'
        });

        const response = await POST(createWebhookRequest());
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.success).toBe(true);

        const payload = supabase.contactsUpsert.mock.calls[0][0] as Record<string, unknown>;
        expect(payload).not.toHaveProperty('name');
        expect(payload.profile_pic).toBe('https://example.com/recovered.jpg');
    });

    it('constructs contact name from first_name and last_name when combined name is missing', async () => {
        const supabase = createSupabaseMock();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({
            id: 'contact_psid_1',
            first_name: 'Maria',
            last_name: 'Santos',
            profile_pic: 'https://example.com/maria.jpg'
        });

        const response = await POST(createWebhookRequest());
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.success).toBe(true);
        expect(mocks.getUserProfile).toHaveBeenCalledWith(
            'contact_psid_1',
            'page_access_token_1',
            { timeoutMs: 2500 }
        );

        const payload = supabase.contactsUpsert.mock.calls[0][0] as Record<string, unknown>;
        expect(payload.name).toBe('Maria Santos');
    });

    it('retries contact upsert without first_interaction_at when schema is older', async () => {
        const supabase = createSupabaseMockWithFirstInteractionColumnFailure();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({
            id: 'contact_psid_1',
            name: 'Fallback Contact',
            profile_pic: 'https://example.com/fallback.jpg'
        });

        const response = await POST(createWebhookRequest());
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.success).toBe(true);
        expect(supabase.contactsUpsert).toHaveBeenCalledTimes(2);

        const firstPayload = supabase.contactsUpsert.mock.calls[0][0] as Record<string, unknown>;
        const secondPayload = supabase.contactsUpsert.mock.calls[1][0] as Record<string, unknown>;

        expect(firstPayload).toHaveProperty('first_interaction_at');
        expect(secondPayload).not.toHaveProperty('first_interaction_at');
    });

    it('falls back to insert for new contact when upsert fails unexpectedly', async () => {
        const supabase = createSupabaseMockWithGenericUpsertFailure();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({
            id: 'contact_psid_1',
            name: 'Broken Contact',
            profile_pic: 'https://example.com/broken.jpg'
        });

        const response = await POST(createWebhookRequest());
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.success).toBe(true);
        expect(supabase.contactsUpsert).toHaveBeenCalledTimes(1);
        expect(supabase.contactsInsert).toHaveBeenCalledTimes(1);
    });

    it('ingests inbound standby events so contacts appear without manual sync', async () => {
        const supabase = createSupabaseMock();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({
            id: 'contact_psid_1',
            name: 'Standby Contact',
            profile_pic: 'https://example.com/standby.jpg'
        });

        const response = await POST(createWebhookRequest({
            object: 'page',
            entry: [
                {
                    id: 'fb_page_1',
                    standby: [
                        {
                            sender: { id: 'contact_psid_1' },
                            recipient: { id: 'fb_page_1' },
                            timestamp: 1700000000000,
                            message: { mid: 'mid.2', text: 'hi from standby' }
                        }
                    ]
                }
            ]
        }));
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.success).toBe(true);
        expect(mocks.getUserProfile).toHaveBeenCalledWith(
            'contact_psid_1',
            'page_access_token_1',
            { timeoutMs: 2500 }
        );
        expect(supabase.contactsUpsert).toHaveBeenCalledTimes(1);
    });

    it('sends welcome as RESPONSE with mapped buttons when welcome config has buttons', async () => {
        const supabase = createSupabaseMock({
            welcomeConfig: {
                enabled: true,
                message_text: 'Hi {first_name} handa ka na bang palakasin sales mo this month?',
                buttons: [
                    { type: 'URL', text: 'CLICK HERE!', url: 'https://meet.google.com/peh-jivc-tgx' },
                    { type: 'QUICK_REPLY', text: 'Talk to sales', payload: '' }
                ]
            }
        });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({
            id: 'contact_psid_1',
            name: 'Jane Contact',
            profile_pic: 'https://example.com/jane.jpg'
        });

        const response = await POST(createWebhookRequest());
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.success).toBe(true);
        expect(mocks.sendMessage).toHaveBeenCalledTimes(1);

        const sendArgs = mocks.sendMessage.mock.calls[0];
        expect(sendArgs[0]).toBe('fb_page_1');
        expect(sendArgs[1]).toBe('page_access_token_1');
        expect(sendArgs[2]).toBe('contact_psid_1');
        expect(sendArgs[4]).toBe('RESPONSE');
        expect(sendArgs[8]).toEqual([
            { type: 'URL', text: 'CLICK HERE!', url: 'https://meet.google.com/peh-jivc-tgx' },
            { type: 'POSTBACK', text: 'Talk to sales', payload: 'Talk to sales' }
        ]);
    });

    it('sends text-only welcome as RESPONSE for a new contact', async () => {
        const supabase = createSupabaseMock({
            welcomeConfig: {
                enabled: true,
                message_text: 'Hi {first_name}! Welcome to our page.',
                buttons: []
            }
        });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.getUserProfile.mockResolvedValue({
            id: 'contact_psid_1',
            name: 'Jane Contact',
            profile_pic: 'https://example.com/jane.jpg'
        });

        const response = await POST(createWebhookRequest());
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.success).toBe(true);
        expect(mocks.sendMessage).toHaveBeenCalledTimes(1);

        const sendArgs = mocks.sendMessage.mock.calls[0];
        expect(sendArgs[3]).toBe('Hi {first_name}! Welcome to our page.');
        expect(sendArgs[4]).toBe('RESPONSE');
        expect(sendArgs[8]).toBeUndefined();
    });
});
