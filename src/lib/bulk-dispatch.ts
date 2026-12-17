import { createHmac, timingSafeEqual } from 'node:crypto';
import { paceOrigin } from './pace-dispatch';

export type BulkRevision = { id: string; updated: string };
export type BulkWorkerConfig = { url: string; key: string };
const path = '/v1/bulk';
const ttl = 30_000;

export function bulkWorkerConfig(): BulkWorkerConfig | undefined {
    const key = process.env.TOKKO_BULK_WORKER_SECRET;
    const value = process.env.TOKKO_BULK_WORKER_URL;
    if (!value || !key || key.length < 32 || process.env.SUPABASE_URL !== paceOrigin ||
        key === process.env.SUPABASE_SERVICE_ROLE_KEY || key === process.env.CRON_SECRET ||
        key === process.env.NEXTAUTH_SECRET) return;
    try {
        const url = new URL(value);
        if (url.protocol === 'https:' && value === url.origin + path) return { url: value, key };
    } catch { /* An invalid optional endpoint leaves the normal sender in place. */ }
}

function sign(config: BulkWorkerConfig, fields: string[]) {
    return createHmac('sha256',config.key).update(JSON.stringify(['tokko-bulk-v1',config.url,...fields])).digest('hex');
}

export function bulkHeaders(config: BulkWorkerConfig, revision?: BulkRevision) {
    const timestamp = String(Date.now());
    const id = revision?.id || '';
    const updated = revision?.updated || '';
    return {
        'x-bulk-time':timestamp, 'x-bulk-campaign':id, 'x-bulk-revision':updated,
        'x-bulk-proof':sign(config,[revision ? 'POST' : 'GET',timestamp,id,updated])
    };
}

export function verifyBulkRequest(config: BulkWorkerConfig, method: string, headers: Headers) {
    const timestamp = headers.get('x-bulk-time') || '';
    const proof = headers.get('x-bulk-proof') || '';
    const id = headers.get('x-bulk-campaign') || '';
    const updated = headers.get('x-bulk-revision') || '';
    if (!/^\d{13}$/.test(timestamp) || Math.abs(Date.now()-Number(timestamp)) > ttl ||
        !/^[0-9a-f]{64}$/.test(proof)) return null;
    if (method === 'POST') {
        if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id) ||
            updated.length > 48 || !Number.isFinite(Date.parse(updated))) return null;
    } else if (method !== 'GET' || id || updated) return null;
    const expected = sign(config,[method,timestamp,id,updated]);
    if (!timingSafeEqual(Buffer.from(proof,'hex'),Buffer.from(expected,'hex'))) return null;
    return { revision: method === 'POST' ? { id, updated } : null, proof };
}

export function bulkReceipt(config: BulkWorkerConfig, proof: string, status: number) {
    return sign(config,['receipt',proof,String(status)]);
}

export async function dispatchBulkCampaign(config: BulkWorkerConfig, revision: BulkRevision) {
    // A failed probe cannot start delivery. Once a POST is attempted, only a
    // signed pre-acceptance refusal permits a local send in this invocation.
    let posted = false;
    try {
        const signal = AbortSignal.timeout(3000);
        for (const method of ['GET','POST']) {
            const headers = bulkHeaders(config, method === 'POST' ? revision : undefined);
            posted = method === 'POST';
            const response = await fetch(config.url,{ method,headers,signal,redirect:'error',cache:'no-store' });
            await response.body?.cancel();
            const verified = response.headers.get('x-bulk-receipt') === bulkReceipt(config,headers['x-bulk-proof'],response.status);
            if (!posted) {
                if (!verified || response.status !== 204) return 'local';
            } else if (verified && response.status === 202) return 'accepted';
            else if (verified && response.status === 409) return 'local';
        }
    } catch { /* The next scheduled check can safely reconcile a lost response. */ }
    return posted ? 'unknown' : 'local';
}
