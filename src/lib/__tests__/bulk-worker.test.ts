import { afterEach, describe, expect, it, vi } from 'vitest';
import { bulkHeaders, bulkWorkerConfig, dispatchBulkCampaign, verifyBulkRequest } from '../bulk-dispatch';
import { createBulkWorker } from '../bulk-worker';
import { eligibleForBulkWorker, paceOrigin } from '../pace-dispatch';

const config = {url:'https://worker.example/v1/bulk', key:'test-only-'.repeat(5)};
const revision = {id:'11111111-1111-4111-8111-111111111111',updated:'2026-12-17T04:08:00Z'};
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); });

describe('dedicated bulk sender', () => {
    it('requires an independent signing key and the expected project and HTTPS path', () => {
        vi.stubEnv('TOKKO_BULK_WORKER_SECRET',config.key);
        vi.stubEnv('SUPABASE_URL',paceOrigin);
        for (const url of ['', 'http://worker.example/v1/bulk','https://user@worker.example/v1/bulk',config.url+'?key=x']) {
            vi.stubEnv('TOKKO_BULK_WORKER_URL',url);
            expect(bulkWorkerConfig()).toBeUndefined();
        }
        vi.stubEnv('TOKKO_BULK_WORKER_URL',config.url);
        expect(bulkWorkerConfig()).toEqual(config);
        vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY',config.key);
        expect(bulkWorkerConfig()).toBeUndefined();
        vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY','different');
        vi.stubEnv('SUPABASE_URL','https://other.example');
        expect(bulkWorkerConfig()).toBeUndefined();
    });
    it('accepts only materialized, active, immediate bulk campaigns outside paced recovery', () => {
        const campaign = {id:revision.id,updated_at:revision.updated,status:'sending',background_delivery_enabled:true,
            total_recipients:1000,audience_materialized_at:revision.updated,message_text:'hello'};
        expect(eligibleForBulkWorker(campaign,2)).toBe(true);
        expect(eligibleForBulkWorker(campaign,3)).toBe(false);
        for (const change of [{status:'draft'},{status:'cancelled'},{total_recipients:999},{background_delivery_enabled:false},
            {is_loop:true},{use_ai_message:true},{use_best_time:true},{scheduled_at:revision.updated},{recurrence:'daily'},
            {audience_materialized_at:null},{message_text:'__TOKKO_MESSAGE_SEQUENCE_V1__["one","two"]'}]) {
            expect(eligibleForBulkWorker({...campaign,...change})).toBe(false);
        }
    });
    it('rejects a changed revision, expired signature, wrong endpoint and health replay', () => {
        vi.useFakeTimers();
        const headers = new Headers(bulkHeaders(config,revision));
        expect(verifyBulkRequest(config,'POST',headers)?.revision).toEqual(revision);
        expect(verifyBulkRequest({...config,url:config.url+'x'},'POST',headers)).toBeNull();
        expect(verifyBulkRequest(config,'POST',new Headers(bulkHeaders(config)))).toBeNull();
        const tampered = new Headers(headers);
        tampered.set('x-bulk-revision','2026-12-17T04:09:00Z');
        expect(verifyBulkRequest(config,'POST',tampered)).toBeNull();
        vi.advanceTimersByTime(31000);
        expect(verifyBulkRequest(config,'POST',headers)).toBeNull();
    });
    it('checks readiness without sending, coalesces duplicate work and drains on shutdown', async () => {
        let finish!: () => void;
        const run = vi.fn(() => new Promise<void>(resolve => { finish=resolve; }));
        const worker = createBulkWorker(config,run);
        expect(worker.handle('GET',new Headers()).status).toBe(401);
        expect(worker.handle('GET',new Headers(bulkHeaders(config))).status).toBe(204);
        expect(run).not.toHaveBeenCalled();
        vi.stubGlobal('fetch',vi.fn(async (url:string,init:RequestInit) => {
            expect(url).toBe(config.url);
            expect(init.body).toBeUndefined();
            expect(init.redirect).toBe('error');
            const headers = new Headers(init.headers);
            expect(JSON.stringify([...headers])).not.toContain(config.key);
            const result = worker.handle(init.method!,headers);
            return new Response(null,{status:result.status,headers:'receipt' in result ? {'x-bulk-receipt':result.receipt} : {}});
        }));
        expect(await dispatchBulkCampaign(config,revision)).toBe('accepted');
        expect(await dispatchBulkCampaign(config,revision)).toBe('accepted');
        expect(run).toHaveBeenCalledOnce();
        const drained = worker.drain();
        expect(await dispatchBulkCampaign(config,revision)).toBe('local');
        finish();
        await drained;
    });
    it('keeps local delivery on a failed probe and never repeats an uncertain submission', async () => {
        const worker = createBulkWorker(config,vi.fn());
        const post = vi.fn(async (_url:string,init:RequestInit) => {
            if (init.method==='POST') throw Error('response dropped');
            const result = worker.handle('GET',new Headers(init.headers));
            return new Response(null,{status:result.status,headers:'receipt' in result ? {'x-bulk-receipt':result.receipt} : {}});
        });
        vi.stubGlobal('fetch',post);
        post.mockRejectedValueOnce(Error('unreachable'));
        expect(await dispatchBulkCampaign(config,revision)).toBe('local');
        expect(post).toHaveBeenCalledTimes(1);
        expect(await dispatchBulkCampaign(config,revision)).toBe('unknown');
        expect(post).toHaveBeenCalledTimes(3);
    });
});
