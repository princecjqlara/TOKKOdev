import { afterEach, describe, expect, it, vi } from 'vitest';
import { measuredFetch, measureWait, traceFunction, traceOutcome, traceProgress } from './operation-telemetry';
afterEach(() => { vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals(); });
describe('privacy-safe operation traces', () => {
    it('records timings and completion without serializing arguments, results, URLs or headers', async () => {
        vi.stubEnv('OPERATION_TRACE_SAMPLE_RATE','1');
        const log = vi.spyOn(console,'info').mockImplementation(() => {});
        vi.stubGlobal('fetch',vi.fn(async () => new Response('{"customer":"private"}',{headers:{'content-length':'22'}})));
        const operation = traceFunction('dashboard',async (_secret: string) => {
            await measureWait('database',async () => ({ credential:'secret' }));
            await (await measuredFetch('https://example.com?access_token=secret')).json();
            traceProgress({ retries:1,queueAgeMs:200 });
            return new Response('private customer body');
        }, () => 1);
        await operation('private credential');
        const trace = JSON.parse(log.mock.calls[0][1]);
        expect(trace).toMatchObject({operation:'dashboard',completed_units:1,database_calls:1,provider_headers_calls:1,
            provider_body_calls:1,retries:1,queue_age_ms:200,response_declared_bytes:22});
        expect(JSON.stringify(log.mock.calls)).not.toMatch(/secret|customer|credential|example.com|access_token/);
    });
    it('distinguishes fallback and thrown failures from completed operations', async () => {
        vi.stubEnv('OPERATION_TRACE_SAMPLE_RATE','1');
        const log = vi.spyOn(console,'info').mockImplementation(() => {});
        await traceFunction('ai_generation',async () => { traceOutcome('fallback');return 'fallback text'; },()=>1)();
        await expect(traceFunction('export',async () => { throw Error('private row'); })()).rejects.toThrow();
        expect(log.mock.calls.map(c=>JSON.parse(c[1]).outcome)).toEqual(['fallback','failure']);
        expect(log.mock.calls.map(c=>JSON.parse(c[1]).completed_units)).toEqual([0,0]);
        expect(JSON.stringify(log.mock.calls)).not.toContain('private row');
    });
    it('links nested work without changing the result and disables logging by default', async () => {
        const log = vi.spyOn(console,'info').mockImplementation(() => {});
        vi.stubEnv('OPERATION_TRACE_SAMPLE_RATE','0');
        expect(await traceFunction('import',async ()=>42)()).toBe(42);expect(log).not.toHaveBeenCalled();
        vi.stubEnv('OPERATION_TRACE_SAMPLE_RATE','1');
        await traceFunction('scheduled_delivery',async ()=>traceFunction('ai_generation',async ()=>42)())();
        const [child,parent] = log.mock.calls.map(c=>JSON.parse(c[1]));
        expect(child.parent).toBe(parent.id);expect(parent.parent).toBeNull();
    });
});
