vi.mock('@/lib/worker-auth', () => ({ workerAuthorized: () => true }));
import { createClient } from '@supabase/supabase-js';
import { NextRequest } from 'next/server';
import { expect, it, vi, beforeEach } from 'vitest';
import { GET } from './route';

const { getSupabaseAdmin, waitUntil, sendMessage, getPersonalizationHistory, generatePersonalizedMessage } = vi.hoisted(() => ({
    getSupabaseAdmin: vi.fn(),
    waitUntil: vi.fn(),
    sendMessage: vi.fn(),
    getPersonalizationHistory: vi.fn(),
    generatePersonalizedMessage: vi.fn()
}));

vi.mock('@vercel/functions', () => ({ waitUntil }));
vi.mock('@/lib/supabase', () => ({ getSupabaseAdmin }));
vi.mock('@/lib/facebook', () => ({ sendMessage, getPersonalizationHistory }));
vi.mock('@/lib/ai', () => ({ generatePersonalizedMessage }));

type Recipient = {
    contact_id: string;
    contact_psid: string | null;
    contact_name: string | null;
    contact_best_hour: number | null;
    claim_token: string;
};

const CAMPAIGN = {
    id: 'campaign_1',
    page_id: 'page_1',
    name: 'Loop',
    created_by: 'user_1',
    ai_prompt: 'Check in',
    pages: [{ fb_page_id: 'fb_1', access_token: 'token_1' }]
};

function recipient(index: number): Recipient {
    return {
        contact_id: `contact_${index}`,
        contact_psid: `psid_${index}`,
        contact_name: `Contact ${index}`,
        contact_best_hour: 12,
        claim_token: `claim_${index}`
    };
}

type RpcCall = { name: string; args: Record<string, unknown> };

function createSupabaseMock(options: {
    campaigns?: unknown[];
    claimBatches?: Recipient[][];
    finishResults?: (boolean | null)[];
} = {}) {
    const rpcCalls: RpcCall[] = [];
    const lastRunUpdates: unknown[] = [];
    let claimIndex = 0;
    let finishIndex = 0;

    const supabase = {
        rpc: (name: string, args: Record<string, unknown>) => {
            rpcCalls.push({ name, args });
            if (name === 'claim_campaign_recipients') {
                const batch = options.claimBatches?.[claimIndex++] ?? [];
                return Promise.resolve({ data: batch, error: null });
            }
            if (name === 'finish_loop_campaign_recipient') {
                const result = options.finishResults?.[finishIndex++] ?? true;
                if (result === null) return Promise.reject(new Error('rpc unavailable'));
                return Promise.resolve({ data: result, error: null });
            }
            return Promise.resolve({ data: null, error: null });
        },
        from: (table: string) => {
            if (table !== 'campaigns') throw new Error(`Unexpected table: ${table}`);
            const query: any = {};
            const chain = () => query;
            query.select = chain;
            query.eq = chain;
            query.or = chain;
            query.limit = chain;
            query.order = chain;
            query.update = (values: Record<string, unknown>) => {
                lastRunUpdates.push(values);
                return { eq: () => Promise.resolve({ data: null, error: null }) };
            };
            query.then = (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) =>
                Promise.resolve({ data: options.campaigns ?? [], error: null }).then(resolve, reject);
            return query;
        }
    };
    (supabase as any).__rpcCalls = rpcCalls;
    (supabase as any).__lastRunUpdates = lastRunUpdates;
    return supabase as any;
}

function rpc(supabase: any, name: string) {
    return (supabase.__rpcCalls as RpcCall[]).filter(call => call.name === name);
}

beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.stubEnv('VERCEL', '0');
    sendMessage.mockImplementation(async (_pageId: string, _token: string, psid: string) => ({
        message_id: `msg_${psid}`
    }));
    getPersonalizationHistory.mockResolvedValue([]);
    generatePersonalizedMessage.mockResolvedValue('Hi there!');
});

it('keeps the due-lease discovery query shape with three campaign slots', async () => {
    const requests: URL[] = [];
    getSupabaseAdmin.mockReturnValue(createClient('https://example.test', 'test', {
        global: { fetch: async (input) => {
            requests.push(new URL(String(input)));
            return Response.json([]);
        } }
    }));
    const response = await GET(new NextRequest('http://localhost/api/cron/campaign-loop'));
    expect(response.status).toBe(200);
    expect(requests).toHaveLength(1);
    const params = requests[0].searchParams;
    expect(params.get('select')).toContain('due:campaign_recipients!inner(contact_id)');
    expect(params.get('is_loop')).toBe('eq.true');
    expect(params.get('loop_status')).toBe('eq.active');
    const [lease, schedule] = params.getAll('due.or');
    const staleBefore = lease?.match(/^\(status\.eq\.pending,and\(status\.eq\.processing,claimed_at\.lt\.(.+)\)\)$/)?.[1];
    const dueAt = schedule?.match(/^\(scheduled_at\.lte\.(.+),next_scheduled_at\.lte\.\1\)$/)?.[1];
    expect(Date.parse(dueAt || '') - Date.parse(staleBefore || '')).toBe(600_000);
    expect(params.get('due.limit')).toBe('1');
    expect(params.get('order')).toBe('last_run_at.asc.nullsfirst,id.asc');
    expect(params.get('limit')).toBe('3');
});

it('claims in chunks of five up to twenty recipients per campaign', async () => {
    const supabase = createSupabaseMock({
        campaigns: [CAMPAIGN],
        claimBatches: [
            [0, 1, 2, 3, 4].map(recipient),
            [5, 6, 7, 8, 9].map(recipient),
            [10, 11, 12, 13, 14].map(recipient),
            [15, 16, 17, 18, 19].map(recipient)
        ]
    });
    getSupabaseAdmin.mockReturnValue(supabase);

    const response = await GET(new NextRequest('http://localhost/api/cron/campaign-loop'));
    const body = await response.json();

    expect(body).toMatchObject({ success: true, messagesSent: 20, messagesFailed: 0 });
    const claims = rpc(supabase, 'claim_campaign_recipients');
    expect(claims).toHaveLength(4);
    expect(claims.every(call => call.args.p_batch_size === 5)).toBe(true);
    expect(rpc(supabase, 'finish_loop_campaign_recipient')).toHaveLength(20);
});

it('stops claiming at the per-campaign cap even when recipients remain due', async () => {
    const chunk = [0, 1, 2, 3, 4].map(recipient);
    const supabase = createSupabaseMock({
        campaigns: [CAMPAIGN],
        claimBatches: [chunk, chunk, chunk, chunk, chunk]
    });
    getSupabaseAdmin.mockReturnValue(supabase);

    const response = await GET(new NextRequest('http://localhost/api/cron/campaign-loop'));
    const body = await response.json();

    expect(body).toMatchObject({ messagesSent: 20 });
    expect(rpc(supabase, 'claim_campaign_recipients')).toHaveLength(4);
});

it('treats a short chunk as a drained queue without another claim', async () => {
    const supabase = createSupabaseMock({
        campaigns: [CAMPAIGN],
        claimBatches: [[0, 1, 2].map(recipient)]
    });
    getSupabaseAdmin.mockReturnValue(supabase);

    await GET(new NextRequest('http://localhost/api/cron/campaign-loop'));

    expect(rpc(supabase, 'claim_campaign_recipients')).toHaveLength(1);
    expect(rpc(supabase, 'finish_loop_campaign_recipient')).toHaveLength(3);
});

it('processes a chunk concurrently without exceeding five in-flight sends', async () => {
    let inFlight = 0;
    let peak = 0;
    sendMessage.mockImplementation(async (_pageId: string, _token: string, psid: string) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise(resolve => setTimeout(resolve, 5));
        inFlight--;
        return { message_id: `msg_${psid}` };
    });
    const supabase = createSupabaseMock({
        campaigns: [CAMPAIGN],
        claimBatches: [[0, 1, 2, 3, 4].map(recipient), [5, 6, 7, 8, 9].map(recipient), []]
    });
    getSupabaseAdmin.mockReturnValue(supabase);

    await GET(new NextRequest('http://localhost/api/cron/campaign-loop'));

    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(5);
    expect(rpc(supabase, 'finish_loop_campaign_recipient')).toHaveLength(10);
});

it('records failures per recipient without stopping its siblings', async () => {
    sendMessage.mockImplementation(async (_pageId: string, _token: string, psid: string) => {
        if (psid === 'psid_2') throw new Error('Graph is unavailable');
        return { message_id: `msg_${psid}` };
    });
    const supabase = createSupabaseMock({
        campaigns: [CAMPAIGN],
        claimBatches: [[0, 1, 2].map(recipient)]
    });
    getSupabaseAdmin.mockReturnValue(supabase);

    const response = await GET(new NextRequest('http://localhost/api/cron/campaign-loop'));
    const body = await response.json();

    expect(body).toMatchObject({ messagesSent: 2, messagesFailed: 1 });
    const finishes = rpc(supabase, 'finish_loop_campaign_recipient');
    expect(finishes).toHaveLength(3);
    const failed = finishes.find(call => call.args.p_success === false);
    expect(failed?.args).toMatchObject({ p_contact_id: 'contact_2', p_error_message: 'Graph is unavailable' });
});

it('finishes recipients that are missing a PSID without sending', async () => {
    const supabase = createSupabaseMock({
        campaigns: [CAMPAIGN],
        claimBatches: [[{ ...recipient(0), contact_psid: null }]]
    });
    getSupabaseAdmin.mockReturnValue(supabase);

    const response = await GET(new NextRequest('http://localhost/api/cron/campaign-loop'));
    const body = await response.json();

    expect(body).toMatchObject({ messagesSent: 0, messagesFailed: 1 });
    expect(sendMessage).not.toHaveBeenCalled();
    const finishes = rpc(supabase, 'finish_loop_campaign_recipient');
    expect(finishes[0].args).toMatchObject({ p_success: false, p_error_message: 'Contact missing PSID' });
});

it('keeps processing later chunks when recording a failure fails', async () => {
    sendMessage.mockImplementation(async (_pageId: string, _token: string, psid: string) => {
        if (psid === 'psid_0') throw new Error('Graph is unavailable');
        return { message_id: `msg_${psid}` };
    });
    const supabase = createSupabaseMock({
        campaigns: [CAMPAIGN],
        claimBatches: [
            [0, 1, 2, 3, 4].map(recipient),
            [5].map(recipient)
        ],
        finishResults: [null]
    });
    getSupabaseAdmin.mockReturnValue(supabase);

    const response = await GET(new NextRequest('http://localhost/api/cron/campaign-loop'));
    const body = await response.json();

    expect(body).toMatchObject({ messagesSent: 5, messagesFailed: 1 });
    expect(rpc(supabase, 'claim_campaign_recipients')).toHaveLength(2);
});

it('acknowledges immediately on Vercel and finishes the loop in the background', async () => {
    vi.stubEnv('VERCEL', '1');
    const supabase = createSupabaseMock({
        campaigns: [CAMPAIGN],
        claimBatches: [[0, 1].map(recipient)]
    });
    getSupabaseAdmin.mockReturnValue(supabase);

    const response = await GET(new NextRequest('http://localhost/api/cron/campaign-loop'));
    expect(await response.json()).toMatchObject({ success: true, background: true });
    expect(waitUntil).toHaveBeenCalledTimes(1);

    await vi.waitFor(() => expect(rpc(supabase, 'finish_loop_campaign_recipient')).toHaveLength(2));
    await waitUntil.mock.calls[0][0];
});

it('updates last_run_at once for a campaign that claimed recipients', async () => {
    const supabase = createSupabaseMock({
        campaigns: [CAMPAIGN],
        claimBatches: [[0, 1].map(recipient), []]
    });
    getSupabaseAdmin.mockReturnValue(supabase);

    await GET(new NextRequest('http://localhost/api/cron/campaign-loop'));

    expect(supabase.__lastRunUpdates).toHaveLength(1);
    expect(supabase.__lastRunUpdates[0]).toHaveProperty('last_run_at');
});

it('does not update last_run_at when no recipients are due', async () => {
    const supabase = createSupabaseMock({
        campaigns: [CAMPAIGN],
        claimBatches: [[]]
    });
    getSupabaseAdmin.mockReturnValue(supabase);

    await GET(new NextRequest('http://localhost/api/cron/campaign-loop'));

    expect(supabase.__lastRunUpdates).toHaveLength(0);
});

it('reports a page without an access token and continues', async () => {
    const supabase = createSupabaseMock({
        campaigns: [{ ...CAMPAIGN, pages: [] }],
        claimBatches: []
    });
    getSupabaseAdmin.mockReturnValue(supabase);

    const response = await GET(new NextRequest('http://localhost/api/cron/campaign-loop'));
    const body = await response.json();

    expect(body).toMatchObject({ success: true, campaignsProcessed: 1, messagesSent: 0 });
    expect(body.errors).toEqual(['Campaign campaign_1: No page access token']);
    expect(rpc(supabase, 'claim_campaign_recipients')).toHaveLength(0);
});
