vi.mock('@/lib/worker-auth', () => ({ workerAuthorized: () => true }));
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DATABASE_REQUEST_TIMEOUT_MS } from '@/lib/database-request';
import type { NextRequest } from 'next/server';
import { OPTIONS } from './route';

const mocks = vi.hoisted(() => ({
    getSupabaseAdmin: vi.fn(),
    sendCampaignById: vi.fn(),
    waitUntil: vi.fn()
}));
vi.mock('@vercel/functions', () => ({ waitUntil: mocks.waitUntil }));

vi.mock('@/lib/supabase', () => ({
    getSupabaseAdmin: mocks.getSupabaseAdmin
}));

vi.mock('@/lib/campaign-send', () => ({
    sendCampaignById: mocks.sendCampaignById
}));

it('identifies the deployed worker through a read-only preflight', () => {
    const response=OPTIONS();
    expect(response.status).toBe(204);
    expect(response.headers.get('X-Tokko-Campaign-Worker-Version')).toBe('2026-12-14-signed');
});

type CampaignRow = {
    id: string;
    page_id: string;
    status: 'scheduled' | 'sending';
    audience_mode: 'specific' | 'dynamic';
    audience_start_date: string | null;
    audience_include_tag_ids: string[];
    audience_exclude_tag_ids: string[];
    audience_materialized_at: string | null;
    recurrence: 'none' | 'daily';
    recurrence_end_at: string | null;
    scheduled_at: string | null;
    next_attempt_at: string | null;
    background_delivery_enabled: boolean;
    updated_at: string;
};

function createRequest(): NextRequest {
    return new Request('http://localhost:3000/api/cron/campaign-scheduled', {
        method: 'GET'
    }) as NextRequest;
}

function createThenableQuery<T>(resultFactory: () => Promise<T>) {
    const query: any = {
        eq: vi.fn(() => query),
        is: vi.fn(() => query),
        lte: vi.fn(() => query),
        in: vi.fn(() => query),
        order: vi.fn(() => query),
        or: vi.fn(() => query),
        limit: vi.fn(() => query),
        select: vi.fn(() => query),
        then: (resolve: (value: T) => unknown, reject: (error: unknown) => unknown) =>
            resultFactory().then(resolve, reject)
    };

    return query;
}

function createCampaign(overrides: Partial<CampaignRow> = {}): CampaignRow {
    return {
        id: 'campaign_1',
        page_id: 'page_1',
        status: 'scheduled',
        audience_mode: 'dynamic',
        audience_start_date: '2026-03-01',
        audience_include_tag_ids: ['tag_a'],
        audience_exclude_tag_ids: ['tag_x'],
        audience_materialized_at: null,
        recurrence: 'none',
        recurrence_end_at: null,
        scheduled_at: '2026-03-22T10:30:00.000Z',
        next_attempt_at: null,
        background_delivery_enabled: true,
        updated_at: '2026-03-22T10:00:00.000Z',
        ...overrides
    };
}

function createSupabaseMock(options: {
    campaignLevelCampaigns?: CampaignRow[];
    staleSendingCampaigns?: CampaignRow[];
    dueRecipientCampaigns?: CampaignRow[];
    immediateCampaigns?: CampaignRow[];
    claimSucceeds?: boolean;
} = {}) {
    const campaignLevelCampaigns = options.campaignLevelCampaigns ?? [createCampaign()];
    const staleSendingCampaigns = options.staleSendingCampaigns ?? [];
    const dueRecipientCampaigns = options.dueRecipientCampaigns ?? [];
    const immediateCampaigns = options.immediateCampaigns ?? [];
    const claimSucceeds = options.claimSucceeds ?? true;

    let campaignSelectCount = 0;
    const campaignsSelect = vi.fn(() => {
        const selection = ++campaignSelectCount;
        return createThenableQuery(async () => ({
            data: selection === 1
                ? campaignLevelCampaigns
                : selection === 2
                    ? staleSendingCampaigns
                    : immediateCampaigns,
            error: null
        }));
    });

    const campaignsUpdateEq = vi.fn();
    const campaignsUpdateSelect = vi.fn();
    const campaignsUpdate = vi.fn((updates: Record<string, unknown>) => {
        const query: any = {
            eq: vi.fn(() => query),
            lte: vi.fn(() => query),
            select: vi.fn(() => {
                campaignsUpdateSelect();
                return Promise.resolve({
                    data: updates.status === 'sending' && claimSucceeds ? [{ id: 'claimed' }] : null,
                    error: null
                });
            }),
            then: (
                resolve: (value: { error: null }) => unknown,
                reject: (error: unknown) => unknown
            ) => Promise.resolve({ error: null }).then(resolve, reject)
        };
        campaignsUpdateEq.mockImplementation(query.eq);
        return query;
    });

    const campaignRecipientsUpsert = vi.fn().mockResolvedValue({ error: null });
    const campaignRecipientsSelect = vi.fn(() => createThenableQuery(async () => ({
        data: dueRecipientCampaigns.map((campaign) => ({
            campaign_id: campaign.id,
            campaigns: campaign
        })),
        error: null
    })));

    const from = vi.fn((table: string) => {
        if (table === 'campaigns') {
            return {
                select: campaignsSelect,
                update: campaignsUpdate
            };
        }

        if (table === 'campaign_recipients') {
            return {
                select: campaignRecipientsSelect,
                upsert: campaignRecipientsUpsert
            };
        }

        throw new Error(`Unexpected table: ${table}`);
    });

    const materializeAudienceRpc = vi.fn().mockResolvedValue({
        data: [{
            recipient_count: 2,
            audience_materialized_at: '2026-03-22T10:30:00.000Z'
        }],
        error: null
    });
    const rpc = vi.fn((name: string, args: Record<string, unknown>) => {
        if (name !== 'materialize_dynamic_campaign_audience') {
            throw new Error(`Unexpected RPC: ${name}`);
        }
        return materializeAudienceRpc(args);
    });

    return {
        from,
        rpc,
        materializeAudienceRpc,
        campaignsSelect,
        campaignsUpdate,
        campaignsUpdateSelect,
        campaignRecipientsUpsert,
        campaignRecipientsSelect
    };
}

async function loadRoute() {
    vi.resetModules();
    return import('./route');
}

describe('GET /api/cron/campaign-scheduled', () => {
    afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv('VERCEL', '0');
    });

    it.each(['accepted','lost','busy'] as const)('handles a %s paced handoff from discovery without duplicate dispatch', async outcome => {
        const { GET } = await loadRoute();
        vi.stubEnv('VERCEL','1');
        vi.stubEnv('SUPABASE_URL','https://ucirfbweulbvjxmvtiox.supabase.co');
        vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY','test-only-'.repeat(5));
        const campaign = {
            ...createCampaign({ id:'11111111-1111-4111-8111-111111111111', status:'sending',
                scheduled_at:null, audience_materialized_at:'2026-03-22T10:00:00Z' }),
            message_text:'hello', use_best_time:false, use_ai_message:false,
            pages: { campaign_delivery_rate_strikes:5 }
        };
        const supabase = createSupabaseMock({ campaignLevelCampaigns:[], immediateCampaigns:[campaign] });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.sendCampaignById.mockResolvedValue({ success:true,body:{partial:true} });
        const post = vi.fn(async (url:string) => {
            if (outcome === 'lost') throw Error('lost acknowledgement');
            return new Response(null,{ status:outcome === 'busy' ? 409 : 202, headers:{'x-tokko-worker':url.split('/').pop()!} });
        });
        vi.stubGlobal('fetch',post);
        await GET(createRequest());
        await mocks.waitUntil.mock.calls[0][0];
        expect(supabase.campaignsSelect).toHaveBeenCalledTimes(3);
        expect(supabase.campaignsSelect).toHaveBeenLastCalledWith(expect.stringContaining('campaign_delivery_rate_strikes'));
        expect(supabase.rpc).not.toHaveBeenCalled();
        expect(post).toHaveBeenCalledTimes(outcome === 'busy' ? 4 : 1);
        if (outcome === 'busy') {
            expect(mocks.sendCampaignById).toHaveBeenCalledOnce();
            expect(mocks.sendCampaignById).toHaveBeenCalledWith(expect.objectContaining({ attemptedHandoff:true }));
        } else expect(mocks.sendCampaignById).not.toHaveBeenCalled();
    });

    it('bounds a stalled discovery read and starts the other discovery queries independently', async () => {
        const { GET } = await loadRoute();
        vi.useFakeTimers();
        const supabase = createSupabaseMock();
        supabase.campaignsSelect.mockImplementationOnce(() => createThenableQuery(() => new Promise(() => {})));
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const pending = GET(createRequest());
        await vi.advanceTimersByTimeAsync(0);
        expect(supabase.campaignsSelect).toHaveBeenCalledTimes(3);
        expect(supabase.campaignRecipientsSelect).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(DATABASE_REQUEST_TIMEOUT_MS);
        expect((await pending).status).toBe(500);
        expect(mocks.sendCampaignById).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('materializes dynamic recipients and dispatches due campaign-level schedules', async () => {
        const { GET } = await loadRoute();
        const supabase = createSupabaseMock();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.sendCampaignById.mockResolvedValue({
            success: true,
            sent: 2,
            failed: 0,
            body: { success: true, sent: 2, failed: 0 }
        });

        const response = await GET(createRequest());

        const discovery = supabase.campaignRecipientsSelect.mock.results[0].value;
        expect(discovery.or).toHaveBeenCalledWith(
            expect.stringContaining('and(status.eq.sending,updated_at.lte.'),
            { referencedTable: 'campaigns' }
        );
        expect(discovery.or.mock.calls[0][0]).toContain('and(status.eq.scheduled,or(next_attempt_at.is.null,next_attempt_at.lte.');
        expect(response.status).toBe(200);
        expect(supabase.materializeAudienceRpc).toHaveBeenCalledWith({
            p_campaign_id: 'campaign_1'
        });
        expect(mocks.sendCampaignById).toHaveBeenCalledWith({
            campaignId: 'campaign_1',
            supabase,
            backgroundOnly: true,
            allowScheduled: true,
            dueAt: expect.any(String),
            sendBatchSize: 100,
            delayBetweenBatchesMs: 0,
            maxRecipientsPerRun: 250,
            maxProcessingTimeMs: 15000,
            includeUnscheduledRecipients: true
        });
    });

    it('acknowledges the scheduler immediately and keeps a long delivery slice alive on Vercel', async () => {
        const { GET } = await loadRoute();
        vi.stubEnv('VERCEL', '1');
        const supabase = createSupabaseMock({ campaignLevelCampaigns: [], immediateCampaigns: [
            createCampaign({ status: 'sending', audience_mode: 'specific', scheduled_at: null })
        ] });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        let finish!: (result: unknown) => void;
        mocks.sendCampaignById.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const response = await GET(createRequest());
        expect(await response.json()).toMatchObject({ success: true, background: true });
        expect(mocks.waitUntil).toHaveBeenCalledTimes(1);
        // Discovery and delivery continue after the HTTP response is ready.
        await vi.waitFor(() => expect(mocks.sendCampaignById).toHaveBeenCalled());
        expect(mocks.sendCampaignById).toHaveBeenCalledWith(expect.objectContaining({
            maxProcessingTimeMs: 210_000, maxRecipientsPerRun: undefined, backgroundOnly: true
        }));
        finish({ success: true, body: {} });
        await mocks.waitUntil.mock.calls[0][0];
    });

    it('continues an immediate campaign when scheduled discovery times out', async () => {
        const { GET } = await loadRoute();
        vi.useFakeTimers();
        const immediate = createCampaign({
            id: 'saved_campaign', status: 'sending', audience_mode: 'specific', scheduled_at: null
        });
        const supabase = createSupabaseMock({ campaignLevelCampaigns: [], immediateCampaigns: [immediate] });
        const select = supabase.campaignsSelect.getMockImplementation()!;
        supabase.campaignsSelect.mockImplementationOnce(() => {
            select(); // Preserve which discovery query receives each fixture.
            return createThenableQuery(() => new Promise(() => {}));
        });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.sendCampaignById.mockResolvedValue({ success: true, body: { partial: true, sent: 4000, remaining: 7000 } });

        const pending = GET(createRequest());
        await vi.advanceTimersByTimeAsync(DATABASE_REQUEST_TIMEOUT_MS);
        const response = await pending;

        expect(response.status).toBe(200);
        expect(mocks.sendCampaignById).toHaveBeenCalledWith(expect.objectContaining({ campaignId: 'saved_campaign' }));
        expect(await response.json()).toMatchObject({ processed: 1, retryable: true, discoveryErrors: [expect.any(String)] });
        expect(vi.getTimerCount()).toBe(0);
    });

    it('dispatches recipient-level scheduled campaigns such as best-time sends', async () => {
        const { GET } = await loadRoute();
        const bestTimeCampaign = createCampaign({
            id: 'campaign_best_time',
            audience_mode: 'specific',
            scheduled_at: null
        });
        const supabase = createSupabaseMock({
            campaignLevelCampaigns: [],
            dueRecipientCampaigns: [bestTimeCampaign]
        });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.sendCampaignById.mockResolvedValue({
            success: true,
            sent: 1,
            failed: 0,
            body: { success: true, sent: 1, failed: 0 }
        });

        const response = await GET(createRequest());

        expect(response.status).toBe(200);
        expect(supabase.materializeAudienceRpc).not.toHaveBeenCalled();
        expect(mocks.sendCampaignById).toHaveBeenCalledWith({
            campaignId: 'campaign_best_time',
            supabase,
            backgroundOnly: true,
            allowScheduled: true,
            dueAt: expect.any(String),
            sendBatchSize: 100,
            delayBetweenBatchesMs: 0,
            maxRecipientsPerRun: 250,
            maxProcessingTimeMs: 15000,
            includeUnscheduledRecipients: false
        });
    });

    it('resumes an immediate million-recipient campaign without a browser worker', async () => {
        const { GET } = await loadRoute();
        const immediateCampaign = createCampaign({
            id: 'campaign_million',
            status: 'sending',
            audience_mode: 'specific',
            audience_materialized_at: '2026-08-13T00:00:00.000Z',
            scheduled_at: null
        });
        const supabase = createSupabaseMock({
            campaignLevelCampaigns: [],
            immediateCampaigns: [immediateCampaign]
        });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.sendCampaignById.mockResolvedValue({
            success: true,
            sent: 250,
            failed: 0,
            body: { success: true, partial: true, sent: 250, failed: 0 }
        });

        const response = await GET(createRequest());

        expect(response.status).toBe(200);
        expect(mocks.sendCampaignById).toHaveBeenCalledWith({
            campaignId: 'campaign_million',
            supabase,
            backgroundOnly: true,
            allowScheduled: false,
            dueAt: undefined,
            sendBatchSize: 100,
            delayBetweenBatchesMs: 0,
            maxRecipientsPerRun: 250,
            maxProcessingTimeMs: 15000,
            includeUnscheduledRecipients: false
        });
    });

    it('materializes large dynamic audiences in one database-side operation', async () => {
        const { GET } = await loadRoute();
        const supabase = createSupabaseMock();
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.sendCampaignById.mockResolvedValue({
            success: true,
            sent: 25,
            failed: 0,
            body: { success: true, partial: true, sent: 25, failed: 0 }
        });

        const response = await GET(createRequest());

        expect(response.status).toBe(200);
        expect(supabase.materializeAudienceRpc).toHaveBeenCalledTimes(1);
        expect(supabase.campaignRecipientsUpsert).not.toHaveBeenCalled();
    });

    it('keeps processing later campaigns when one campaign worker throws', async () => {
        const { GET } = await loadRoute();
        const first = createCampaign({ id: 'campaign_bad', audience_mode: 'specific' });
        const second = createCampaign({ id: 'campaign_good', page_id: 'page_2', audience_mode: 'specific' });
        const supabase = createSupabaseMock({ campaignLevelCampaigns: [first, second] });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.sendCampaignById
            .mockRejectedValueOnce(new Error('temporary worker disconnect'))
            .mockResolvedValueOnce({
                success: true,
                sent: 1,
                failed: 0,
                body: { success: true, sent: 1, failed: 0 }
            });

        const response = await GET(createRequest());
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(mocks.sendCampaignById).toHaveBeenCalledTimes(2);
        expect(body.results[0]).toEqual(expect.objectContaining({
            campaignId: 'campaign_bad',
            retryable: true
        }));
        expect(body.results[1]).toEqual(expect.objectContaining({
            campaignId: 'campaign_good',
            success: true
        }));
    });

    it('bounds stalled audience setup and keeps the campaign queued for the next run', async () => {
        const { GET } = await loadRoute();
        vi.useFakeTimers();
        const supabase = createSupabaseMock();
        supabase.materializeAudienceRpc.mockImplementationOnce(() => new Promise(() => {}));
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        const pending = GET(createRequest());
        await vi.advanceTimersByTimeAsync(DATABASE_REQUEST_TIMEOUT_MS);
        expect((await pending).status).toBe(200);
        expect(supabase.campaignsUpdate).toHaveBeenCalledWith(expect.objectContaining({
            status: 'scheduled', next_attempt_at: expect.any(String)
        }));
        expect(mocks.sendCampaignById).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('returns resumable results even if saving worker recovery stalls', async () => {
        const { GET } = await loadRoute();
        vi.useFakeTimers();
        const supabase = createSupabaseMock({ campaignLevelCampaigns: [], immediateCampaigns: [
            createCampaign({ status: 'sending', scheduled_at: null, audience_mode: 'specific' })
        ] });
        supabase.campaignsUpdate.mockImplementationOnce(() => {
            const query: any = { then: () => new Promise(() => {}) };
            query.eq = () => query;
            return query;
        });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.sendCampaignById.mockRejectedValueOnce(new Error('Worker disconnected'));
        const pending = GET(createRequest());
        await vi.advanceTimersByTimeAsync(DATABASE_REQUEST_TIMEOUT_MS);
        expect(await (await pending).json()).toMatchObject({ processed: 1, results: [{ retryable: true }] });
        expect(vi.getTimerCount()).toBe(0);
    });

    it('skips campaigns that another cron invocation already claimed', async () => {
        const { GET } = await loadRoute();
        const supabase = createSupabaseMock({ claimSucceeds: false });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);

        const response = await GET(createRequest());
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.results[0]).toEqual(expect.objectContaining({
            campaignId: 'campaign_1',
            skipped: true
        }));
        expect(mocks.sendCampaignById).not.toHaveBeenCalled();
    });

    it('uses both worker slots for immediate campaigns when no scheduled work is due', async () => {
        const { GET } = await loadRoute();
        const immediateCampaigns = ['first', 'second'].map(id => createCampaign({
            id, page_id: `page_${id}`, status: 'sending', audience_mode: 'specific', scheduled_at: null
        }));
        const supabase = createSupabaseMock({ campaignLevelCampaigns: [], immediateCampaigns });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.sendCampaignById.mockResolvedValue({ success: true, body: { partial: true } });

        await GET(createRequest());

        expect(mocks.sendCampaignById).toHaveBeenCalledTimes(2);
        expect(mocks.sendCampaignById.mock.calls.map(([options]) => options.campaignId)).toEqual(['first', 'second']);
    });

    it('runs four different Pages concurrently within the worker budget', async () => {
        const { GET } = await loadRoute();
        const campaigns = Array.from({ length: 6 }, (_, i) => createCampaign({
            id: `campaign_${i}`, page_id: `page_${i}`, status: 'sending', scheduled_at: null, audience_mode: 'specific'
        }));
        const supabase = createSupabaseMock({ campaignLevelCampaigns: [], immediateCampaigns: campaigns });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        let started = 0;
        const finish: Array<() => void> = [];
        mocks.sendCampaignById.mockImplementation(() => new Promise(resolve => {
            started++; finish.push(() => resolve({ success: true, body: {} }));
        }));
        const pending = GET(createRequest());
        await vi.waitFor(() => expect(started).toBe(4));
        expect(mocks.sendCampaignById.mock.calls.map(([options]) => options.campaignId)).toEqual(campaigns.slice(0, 4).map(row => row.id));
        finish.forEach(done => done());
        expect((await pending).status).toBe(200);
    });

    it('keeps a recovered best-time campaign restricted to due recipients', async () => {
        const { GET } = await loadRoute();
        const campaign = createCampaign({
            status: 'sending', scheduled_at: null, audience_mode: 'specific',
            background_delivery_enabled: false, updated_at: '2020-01-01T00:00:00.000Z'
        });
        const supabase = createSupabaseMock({ campaignLevelCampaigns: [], dueRecipientCampaigns: [campaign] });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.sendCampaignById.mockResolvedValue({ success: true, body: { partial: true } });

        await GET(createRequest());

        expect(mocks.sendCampaignById).toHaveBeenCalledWith(expect.objectContaining({
            allowScheduled: true, dueAt: expect.any(String), includeUnscheduledRecipients: false
        }));
    });

    it('starts the second campaign while the first delivery slice is still running', async () => {
        const { GET } = await loadRoute();
        const supabase = createSupabaseMock({ campaignLevelCampaigns: [
            createCampaign({ id: 'first', audience_mode: 'specific' }),
            createCampaign({ id: 'second', page_id: 'page_2', audience_mode: 'specific' })
        ] });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        let finishFirst!: (result: unknown) => void;
        let secondStarted!: () => void;
        const started = new Promise<void>(resolve => { secondStarted = resolve; });
        mocks.sendCampaignById.mockImplementation(({ campaignId }) => {
            if (campaignId === 'first') return new Promise(resolve => { finishFirst = resolve; });
            secondStarted();
            return Promise.resolve({ success: true, body: {} });
        });

        const response = GET(createRequest());
        try {
            await started;
            expect(mocks.sendCampaignById).toHaveBeenCalledTimes(2);
        } finally {
            finishFirst({ success: true, body: {} });
        }
        expect((await response).status).toBe(200);
    });
    it('does not schedule overlapping campaigns for the same Page', async () => {
        const { GET } = await loadRoute();
        const supabase = createSupabaseMock({ campaignLevelCampaigns: [], immediateCampaigns: [
            createCampaign({ id: 'first', status: 'sending', scheduled_at: null }),
            createCampaign({ id: 'second', status: 'sending', scheduled_at: null })
        ] });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.sendCampaignById.mockResolvedValue({ success: true, body: { partial: true } });
        await GET(createRequest());
        expect(mocks.sendCampaignById).toHaveBeenCalledTimes(1);
    });

    it('reserves all four dispatch slots for ready Pages', async () => {
        const { GET } = await loadRoute();
        const campaigns = Array.from({ length: 8 }, (_, i) => ({
            ...createCampaign({ id: 'c' + i, page_id: 'p' + i, status: 'sending', scheduled_at: null }),
            pages: { campaign_delivery_lease_until: i < 3 ? '2099-01-01T00:00:00Z' : null,
                campaign_delivery_cooldown_until: i === 3 ? '2099-01-01T00:00:00Z' : null }
        }));
        mocks.getSupabaseAdmin.mockReturnValue(createSupabaseMock({ campaignLevelCampaigns: [], immediateCampaigns: campaigns }));
        mocks.sendCampaignById.mockResolvedValue({ success: true, body: { partial: true } });
        await GET(createRequest());
        expect(mocks.sendCampaignById.mock.calls.map(([options]) => options.campaignId)).toEqual(['c4','c5','c6','c7']);
    });

    it('finds another Page behind several immediate campaigns for one Page', async () => {
        const { GET } = await loadRoute();
        const supabase = createSupabaseMock({ campaignLevelCampaigns: [], immediateCampaigns: [
            createCampaign({ id: 'first', status: 'sending', scheduled_at: null }),
            createCampaign({ id: 'same_page', status: 'sending', scheduled_at: null }),
            createCampaign({ id: 'other_page', page_id: 'page_2', status: 'sending', scheduled_at: null })
        ] });
        mocks.getSupabaseAdmin.mockReturnValue(supabase);
        mocks.sendCampaignById.mockResolvedValue({ success: true, body: { partial: true } });
        await GET(createRequest());
        expect(mocks.sendCampaignById.mock.calls.map(([options]) => options.campaignId)).toEqual(['first', 'other_page']);
        const immediateQuery = supabase.campaignsSelect.mock.results[2].value;
        expect(immediateQuery.limit).toHaveBeenCalledWith(100);
    });
});
