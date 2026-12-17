import { createHmac, timingSafeEqual } from 'node:crypto';
import deployment from '../../config/deployment.json';
import { parseCampaignMessageParts } from './campaign-message-sequence';

export const paceOrigin = `https://${deployment.databaseProject}.supabase.co`;
export const paceWorkers = ['tokko-paced-v1', 'tokko-paced-b-v1', 'tokko-paced-c-v1'] as const;
type WorkerName = typeof paceWorkers[number];
const endpoint = (worker: WorkerName) => `${paceOrigin}/functions/v1/${worker}`;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
type Revision = { id: string; updated: string };

// Never forward a Page token, message, recipient, or reusable authentication key.
// Bind the request to one revision. The receiver re-reads it before acquisition.
function signature(key: string, timestamp: string, worker: WorkerName, revision?: Revision) {
    return createHmac('sha256', key).update(JSON.stringify([
        endpoint(worker), timestamp, revision ? 'deliver' : 'health', revision?.id, revision?.updated
    ])).digest('hex');
}

export function paceHeaders(key: string, revision?: Revision, worker: WorkerName = paceWorkers[0]) {
    const timestamp = String(Date.now());
    const headers = new Headers({ 'x-tokko-issued': timestamp, 'x-tokko-proof': signature(key, timestamp, worker, revision) });
    if (revision) {
        headers.set('x-tokko-campaign', revision.id);
        headers.set('x-tokko-revision', revision.updated);
    }
    return headers;
}

export function verifyPaceRequest(request: Request, keys: string[], worker: WorkerName = paceWorkers[0]) {
    const timestamp = request.headers.get('x-tokko-issued') || '';
    const proof = request.headers.get('x-tokko-proof') || '';
    if (!/^\d{13}$/.test(timestamp) || Math.abs(Date.now() - Number(timestamp)) > 30_000 ||
        !/^[a-f0-9]{64}$/.test(proof)) return null;
    const revision = request.method === 'POST' ? {
        id: request.headers.get('x-tokko-campaign') || '', updated: request.headers.get('x-tokko-revision') || ''
    } : undefined;
    if (revision ? !uuid.test(revision.id) || revision.updated.length > 48 ||
        !Number.isFinite(Date.parse(revision.updated)) : request.method !== 'GET') return null;
    const key = keys.find(k => typeof k === 'string' && k.length >= 32 &&
        timingSafeEqual(Buffer.from(proof, 'hex'), Buffer.from(signature(k, timestamp, worker, revision), 'hex')));
    return key ? { key, revision } : null;
}

export function eligibleForPacedWorker(campaign: {
    id: string; status: string; updated_at: string; background_delivery_enabled: boolean;
    audience_materialized_at?: string | null; is_loop?: boolean; use_ai_message?: boolean;
    scheduled_at?: string | null; use_best_time?: boolean; recurrence?: string | null; message_text?: string;
}, strikes = 0) {
    return strikes >= 3 && campaign.status === 'sending' && campaign.background_delivery_enabled &&
        uuid.test(campaign.id) && Number.isFinite(Date.parse(campaign.updated_at)) &&
        Boolean(campaign.audience_materialized_at) && !campaign.scheduled_at && !campaign.use_best_time &&
        !campaign.is_loop && !campaign.use_ai_message && (campaign.recurrence || 'none') === 'none' &&
        parseCampaignMessageParts(campaign.message_text).length === 1;
}

export async function dispatchPacedCampaign(revision: Revision): Promise<'accepted' | 'local' | 'unknown'> {
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!key || process.env.SUPABASE_URL !== paceOrigin || process.env.TOKKO_PACED_WORKER_DISABLED === 'true') return 'local';
    try {
        const signal = AbortSignal.timeout(5000);
        for (const worker of paceWorkers) {
            const response = await fetch(endpoint(worker), { method: 'POST', headers: paceHeaders(key, revision, worker),
                signal, cache: 'no-store', redirect: 'error' });
            await response.body?.cancel();
            const identified = response.headers.get('x-tokko-worker') === worker;
            if (response.status === 202 && identified) return 'accepted';
            // Only our explicit pre-acceptance busy reply permits another dispatch.
            if (response.status === 409 && identified) continue;
            return [401, 403, 404, 429, 503].includes(response.status) ? 'local' : 'unknown';
        }
        return 'local';
    } catch { /* An acknowledgement can be lost after the other worker has started. */ }
    return 'unknown';
}
