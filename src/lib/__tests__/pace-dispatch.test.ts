import { afterEach, describe, expect, it, vi } from 'vitest';
import { dispatchPacedCampaign, eligibleForPacedWorker, paceHeaders, paceOrigin, verifyPaceRequest } from '../pace-dispatch';

const key = 'test-only-'.repeat(6);
const revision = { id:'11111111-1111-4111-8111-111111111111',updated:'2026-12-17T03:00:00.000Z' };
const campaign = { id:revision.id, status:'sending',updated_at:revision.updated,background_delivery_enabled:true,
    audience_materialized_at:revision.updated, message_text:'hello' };
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();vi.useRealTimers();});

describe('paced delivery handoff',()=>{
    it('authenticates only the signed operation and exact revision for 30 seconds',()=>{
        vi.useFakeTimers();
        const headers=paceHeaders(key,revision);
        const verify=(method='POST')=>verifyPaceRequest(new Request(paceOrigin,{method,headers}),[key]);
        expect(verify()?.revision).toEqual(revision);
        expect(verify('GET')).toBeNull();
        expect(verifyPaceRequest(new Request(paceOrigin,{method:'POST',headers:paceHeaders(key)}),[key])).toBeNull();
        expect(verifyPaceRequest(new Request(paceOrigin,{headers:paceHeaders(key)}),[key])?.key).toBe(key);
        expect(verifyPaceRequest(new Request(paceOrigin,{method:'POST',headers}),['x'.repeat(40)])).toBeNull();
        headers.set('x-tokko-revision','2026-12-17T03:01:00.000Z');
        expect(verify()).toBeNull();
        headers.set('x-tokko-revision',revision.updated);
        vi.advanceTimersByTime(31_000);
        expect(verify()).toBeNull();
    });
    it('keeps all other work on the existing path',()=>{
        expect(eligibleForPacedWorker(campaign,3)).toBe(true);
        expect(eligibleForPacedWorker(campaign,2)).toBe(false);
        for (const change of [{status:'draft'},{status:'cancelled'},{background_delivery_enabled:false},
            {is_loop:true},{use_ai_message:true},{use_best_time:true},{scheduled_at:revision.updated},
            {recurrence:'daily'},{audience_materialized_at:null},{message_text:'__TOKKO_MESSAGE_SEQUENCE_V1__["one","two"]'}]) {
            expect(eligibleForPacedWorker({...campaign,...change},5)).toBe(false);
        }
    });
    it('tries a separately signed worker only on a confirmed busy response', async()=>{
        vi.stubEnv('SUPABASE_URL',paceOrigin);
        vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY',key);
        const send=vi.fn().mockResolvedValueOnce(new Response(null,{status:409,headers:{'x-tokko-worker':'tokko-paced-v1'}}))
            .mockResolvedValueOnce(new Response(null,{status:202,headers:{'x-tokko-worker':'tokko-paced-b-v1'}}))
            .mockResolvedValueOnce(new Response(null,{status:409}));
        vi.stubGlobal('fetch',send);
        expect(await dispatchPacedCampaign(revision)).toBe('accepted');
        expect(send).toHaveBeenCalledTimes(2);
        const [url,init]=send.mock.calls[1];
        const request = new Request(url,init);
        expect(verifyPaceRequest(request,[key])).toBeNull();
        expect(verifyPaceRequest(request,[key],'tokko-paced-b-v1')?.revision).toEqual(revision);
        expect(await dispatchPacedCampaign(revision)).toBe('unknown');
        expect(send).toHaveBeenCalledTimes(3);
    });
    it('sends no secret or message and never retries an ambiguous acknowledgement',async()=>{
        vi.stubEnv('SUPABASE_URL',paceOrigin);
        vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY',key);
        const send=vi.fn().mockResolvedValueOnce(new Response(null,{status:404}))
            .mockRejectedValueOnce(new Error('lost response'));
        vi.stubGlobal('fetch',send);
        expect(await dispatchPacedCampaign(revision)).toBe('local');
        expect(await dispatchPacedCampaign(revision)).toBe('unknown');
        expect(send).toHaveBeenCalledTimes(2);
        const [url,init]=send.mock.calls[0];
        expect(url).toBe(paceOrigin+'/functions/v1/tokko-paced-v1');
        expect(init.redirect).toBe('error');
        expect(JSON.stringify(Array.from(init.headers.entries()))).not.toContain(key);
        expect(init.body).toBeUndefined();
        vi.stubEnv('SUPABASE_URL','https://example.invalid');
        expect(await dispatchPacedCampaign(revision)).toBe('local');
        expect(send).toHaveBeenCalledTimes(2);
    });
});
