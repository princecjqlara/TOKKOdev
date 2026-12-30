import { afterEach, describe, expect, it, vi } from 'vitest';
import { DATABASE_REQUEST_TIMEOUT_MS } from '../database-request';
import { bulkDeliveryKey } from '../bulk-delivery-key';
import { claimCampaignSlice, claimCampaignRecipients, createDispatchGuard, finishCampaignRecipientBatch, getCampaignDeliveryProgress } from '../campaign-recipient-queue';

vi.mock('../supabase', () => ({ getSupabaseAdmin: vi.fn() }));

const results = [{ contact_id: 'contact', success: true, error_message: null }];
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe('horizontal campaign leases', () => {
    it('matches rendered sends across composers, with distinct keys for other Pages, people and media', () => {
        const parts = [{ text: 'Hello' }];
        const key = bulkDeliveryKey('page', 'person', parts, 'notice', 'en-US');
        expect(key).toEqual(bulkDeliveryKey('page', 'person ', [{text:' Hello ',templateName:'notice'}]));
        expect(key.recipient).not.toEqual(bulkDeliveryKey('page', 'other', parts).recipient);
        expect(key.recipient).not.toEqual(bulkDeliveryKey('other', 'person', parts).recipient);
        expect(key.message).not.toEqual(bulkDeliveryKey('page','person',parts,'notice','en_US',
            {type:'image',url:'https://example.com/image'}).message);
        expect(key.message).not.toEqual(bulkDeliveryKey('page','person',[{ text: 'Bye' }],'notice').message);
    });

    it('separates new starts from rechecks and fails closed on a duplicate', async () => {
        const rpc = vi.fn().mockResolvedValueOnce({data:true}).mockResolvedValueOnce({error:{code:'TKDUP'}});
        const guard = createDispatchGuard({rpc} as never, 'campaign','owner','token',undefined,'attempt');
        const key = bulkDeliveryKey('page','person',[{text:'Hello'}]);
        expect(await Promise.all([guard('a'),guard('b',key),guard('c')])).toEqual([true,'duplicate','duplicate']);
        expect(rpc.mock.calls.map(([name]) => name)).toEqual(['tokko_horizontal_check_dispatch','tokko_horizontal_check_dispatch_once']);
        expect(rpc.mock.calls[1][1]).toMatchObject({p_contacts:['b'],p_keys:[key]});
    });

    it('never falls back to a tokenless claim', async () => {
        vi.stubEnv('TOKKO_HORIZONTAL_OWNERS','1');
        const rpc = vi.fn().mockResolvedValue({ error: new Error('offline') });
        const args = { supabase: { rpc } as never, campaignId:'campaign', batchSize:5 };
        await expect(claimCampaignSlice(args)).rejects.toThrow('Page delivery lease');
        expect(rpc).not.toHaveBeenCalled();
        await expect(claimCampaignSlice({ ...args, pageOwner:'lease' })).rejects.toThrow('offline');
        expect(rpc).toHaveBeenCalledExactlyOnceWith('tokko_horizontal_claim_campaign_slice', {
            p_campaign_id:'campaign', p_page_owner:'lease', p_due_at:null, p_batch_size:5, p_include_unscheduled:false
        });
    });

    it('rejects mixed tokens, duplicate members and claims after a manual Stop', async () => {
        vi.stubEnv('TOKKO_HORIZONTAL_OWNERS','1');
        const row = { contact_id:'one',claim_token:'batch' };
        for (const data of [
            { status:'sending', batch:[row, { contact_id:'two',claim_token:'other' }] },
            { status:'sending', batch:[row,row] },
            { status:'draft', batch:[row] }
        ]) {
            const rpc = vi.fn().mockResolvedValue({ data });
            await expect(claimCampaignSlice({ supabase:{ rpc } as never, campaignId:'campaign', pageOwner:'lease', batchSize:5 })).rejects.toThrow();
        }
    });

    it('batches current starts and closes the batch when the next authorization fails', async () => {
        const rpc = vi.fn().mockResolvedValueOnce({ data:true }).mockRejectedValueOnce(new Error('unavailable'));
        const check = createDispatchGuard({ rpc } as never,'campaign','lease','token');
        expect(await Promise.all(['a','b','c'].map(id => check(id)))).toEqual([true,true,true]);
        expect(rpc).toHaveBeenCalledExactlyOnceWith('tokko_horizontal_check_dispatch',{
            p_campaign_id:'campaign', p_page_owner:'lease',p_claim_token:'token', p_contacts:['a','b','c']
        });
        expect(await check('a')).toBe(false);
        expect(await check('d')).toBe(false);
        expect(rpc).toHaveBeenCalledTimes(2);
    });
});

describe('saving campaign delivery results', () => {
    it.each([null, [], {}, [{ sent_count: 1, failed_count: 0 }], [{ sent_count: -1, failed_count: 0, remaining_count: 0 }]])(
        'does not interpret missing or invalid progress as a completed campaign: %j', async data => {
            const rpc = vi.fn().mockResolvedValue({ data, error: null });
            await expect(getCampaignDeliveryProgress({ rpc } as never, 'campaign')).rejects.toThrow('valid campaign delivery progress');
        });

    it('reads exact million-recipient counters including bigint strings', async () => {
        const rpc = vi.fn().mockResolvedValue({ data: [{ sent_count: 500, failed_count: 1, remaining_count: '1999504' }], error: null });
        expect(await getCampaignDeliveryProgress({ rpc } as never, 'campaign')).toEqual({ sent: 500, failed: 1, remaining: 1999504 });
    });

    it('keeps a missing claim response retryable instead of treating it as an empty queue', async () => {
        const rpc = vi.fn().mockResolvedValue({ data: null, error: null });
        await expect(claimCampaignRecipients({ supabase: { rpc } as never, campaignId: 'campaign', batchSize: 25 }))
            .rejects.toThrow('valid campaign recipient batch');
    });
    it('rejects a missing status or malformed combined batch', async () => {
        for (const data of [null, {}, { batch: [] }, { status: 'sending' }, { status: 'sending', batch: [{}] }]) {
            const rpc = vi.fn().mockResolvedValue({ data, error: null });
            await expect(claimCampaignSlice({ supabase: { rpc } as never, campaignId: 'campaign', batchSize: 1 })).rejects.toThrow();
        }
    });

    it('saves accepted receipts and observes a manual Stop in one request', async () => {
        const rpc = vi.fn().mockResolvedValue({ data: { completed: 1, status: 'draft' }, error: null });
        await expect(finishCampaignRecipientBatch({ supabase: { rpc } as never,
            campaignId: 'campaign', claimToken: 'claim', results })).resolves.toBe('draft');
        expect(rpc).toHaveBeenCalledTimes(1);
    });

    it('retries a thrown database deadline with the same claim and delivery results', async () => {
        vi.useFakeTimers();
        const rpc = vi.fn().mockImplementationOnce(() => new Promise(() => {}))
            .mockResolvedValue({ data: { completed: 1, status: 'sending' }, error: null });
        const pending = finishCampaignRecipientBatch({ supabase: { rpc } as never,
            campaignId: 'campaign', claimToken: 'claim', results });
        await vi.advanceTimersByTimeAsync(DATABASE_REQUEST_TIMEOUT_MS + 250);
        await pending;
        expect(rpc).toHaveBeenCalledTimes(2);
        expect(rpc.mock.calls[1]).toEqual(rpc.mock.calls[0]);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('retries both incomplete results and transport errors before the third save succeeds', async () => {
        vi.useFakeTimers();
        const rpc = vi.fn().mockResolvedValueOnce({ data: 0, error: null })
            .mockRejectedValueOnce(new Error('fetch failed')).mockResolvedValue({ data: { completed: 1, status: 'sending' }, error: null });
        const pending = finishCampaignRecipientBatch({ supabase: { rpc } as never,
            campaignId: 'campaign', claimToken: 'claim', results });
        await vi.advanceTimersByTimeAsync(750);
        await pending;
        expect(rpc).toHaveBeenCalledTimes(3);
        expect(rpc.mock.calls[2]).toEqual(rpc.mock.calls[0]);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('bounds each save run at three attempts so the campaign can defer to a later worker', async () => {
        vi.useFakeTimers();
        const error = new Error('database connection failed');
        const rpc = vi.fn().mockRejectedValue(error);
        const pending = finishCampaignRecipientBatch({ supabase: { rpc } as never,
            campaignId: 'campaign', claimToken: 'claim', results });
        const rejected = expect(pending).rejects.toBe(error);
        await vi.advanceTimersByTimeAsync(750);
        await rejected;
        expect(rpc).toHaveBeenCalledTimes(3);
        expect(vi.getTimerCount()).toBe(0);
    });
});
