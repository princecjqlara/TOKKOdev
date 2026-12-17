import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { dispatchScheduledImport, importHeaders, importOrigin, importWorker, verifyImportRequest } from '../import-dispatch';

const key = 'fake-test-'.repeat(5);
const url = importOrigin + '/functions/v1/' + importWorker;
beforeEach(() => {
    vi.stubEnv('VERCEL', '1');
    vi.stubEnv('SUPABASE_URL', importOrigin);
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', key);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('does not allow a health check, wrong key or stale proof to start a scheduled import', () => {
    vi.useFakeTimers();
    const headers = importHeaders(key, 'GET');
    expect(verifyImportRequest(new Request(url, { headers }), [key])).toBe(key);
    expect(verifyImportRequest(new Request(url, { headers, method: 'POST' }), [key])).toBeUndefined();
    expect(verifyImportRequest(new Request(url, { headers }), [key + 'x'])).toBeUndefined();
    vi.advanceTimersByTime(31_000);
    expect(verifyImportRequest(new Request(url, { headers }), [key])).toBeUndefined();
});

it.each([[202, 'accepted'], [409, 'local'], [503, 'local'], [500, 'unknown']] as const)(
    'handles HTTP %i without forwarding a Page or credentials', async (status, expected) => {
        const fetch = vi.fn(async (endpoint: string, init: RequestInit) => {
            expect(endpoint).toBe(url);
            expect(init.body).toBeUndefined();
            expect(verifyImportRequest(new Request(endpoint, init), [key])).toBe(key);
            expect(JSON.stringify([...new Headers(init.headers)])).not.toContain(key);
            return new Response(null, { status, headers: { 'x-tokko-worker': importWorker } });
        });
        vi.stubGlobal('fetch', fetch);
        expect(await dispatchScheduledImport()).toBe(expected);
        expect(fetch).toHaveBeenCalledOnce();
    });

it('retains a local rollback path and never races a lost acknowledgement', async () => {
    const fetch = vi.fn().mockRejectedValue(Error('timeout'));
    vi.stubGlobal('fetch', fetch);
    vi.stubEnv('TOKKO_IMPORT_WORKER_DISABLED', 'true');
    expect(await dispatchScheduledImport()).toBe('local');
    expect(fetch).not.toHaveBeenCalled();
    vi.stubEnv('TOKKO_IMPORT_WORKER_DISABLED', 'false');
    expect(await dispatchScheduledImport()).toBe('unknown');
    expect(fetch).toHaveBeenCalledOnce();
});
