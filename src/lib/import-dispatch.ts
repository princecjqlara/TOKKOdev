import { createHmac, timingSafeEqual } from 'node:crypto';
import deployment from '../../config/deployment.json';

export const importWorker = 'tokko-import-v1';
export const importOrigin = `https://${deployment.databaseProject}.supabase.co`;
const endpoint = `${importOrigin}/functions/v1/${importWorker}`;

// A scheduled request has no payload. Only the primary can select the next eligible Page.
function proof(key: string, method: string, issued: string) {
    return createHmac('sha256', key).update(JSON.stringify([endpoint, method, issued])).digest('hex');
}

export function importHeaders(key: string, method: 'GET' | 'POST') {
    const issued = String(Date.now());
    return new Headers({ 'x-tokko-issued': issued, 'x-tokko-proof': proof(key, method, issued) });
}

export function verifyImportRequest(request: Request, keys: string[]) {
    const issued = request.headers.get('x-tokko-issued') || '';
    const signature = request.headers.get('x-tokko-proof') || '';
    if (!['GET', 'POST'].includes(request.method) || !/^\d{13}$/.test(issued) ||
        Math.abs(Date.now() - Number(issued)) > 30_000 || !/^[a-f0-9]{64}$/.test(signature)) return;
    return keys.find(key => typeof key === 'string' && key.length >= 32 &&
        timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(proof(key, request.method, issued), 'hex')));
}

export async function dispatchScheduledImport(): Promise<'accepted' | 'local' | 'unknown'> {
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (process.env.VERCEL !== '1' || process.env.TOKKO_IMPORT_WORKER_DISABLED === 'true' ||
        process.env.SUPABASE_URL !== importOrigin || !key || key.length < 32) return 'local';
    try {
        const result = await fetch(endpoint, { method: 'POST', headers: importHeaders(key, 'POST'),
            cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(4500) });
        await result.body?.cancel();
        const identified = result.headers.get('x-tokko-worker') === importWorker;
        if (identified && result.status === 202) return 'accepted';
        if ((identified && result.status === 409) || [401, 403, 404, 429, 503].includes(result.status)) return 'local';
    } catch { /* A timeout can arrive after the primary granted a lease. */ }
    return 'unknown';
}
