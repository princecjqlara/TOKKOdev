import { createClient } from '@supabase/supabase-js';
import { sendCampaignById } from '../../src/lib/campaign-send';
import { paceWorkers, paceOrigin, verifyPaceRequest } from '../../src/lib/pace-dispatch';

declare const Deno: {
    env: { get(name: string): string | undefined };
    serve(fn: (request: Request) => Promise<Response>): void;
};
declare const EdgeRuntime: { waitUntil(job: Promise<void>): void };
declare const TOKKO_WORKER_INDEX: number;
const paceFunction = paceWorkers[TOKKO_WORKER_INDEX];

const origin = Deno.env.get('SUPABASE_URL');
const keys = Object.values<string>(JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}'));
const headers = { 'x-tokko-worker': paceFunction, 'cache-control': 'no-store' };
const response = (status: number) => new Response(null, { status, headers });
const boot = Date.now();
let busy = false;

Deno.serve(async request => {
    if (origin !== paceOrigin) return response(503);
    const auth = verifyPaceRequest(request, keys, paceFunction);
    if (!auth) return response(401);
    const supabase = createClient(origin, auth.key, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    });
    // A signed GET checks only schema visibility. It cannot start a delivery.
    if (!auth.revision) {
        const { error } = await supabase.from('campaigns').select('id,updated_at').limit(0);
        return response(error ? 503 : 204);
    }
    // Reserve headroom below the 150s host limit for Meta and durable receipt
    // writes. Never start a second slice on a busy or nearly retired isolate.
    if (busy || Date.now() - boot > 35_000) return response(409);
    busy = true;
    EdgeRuntime.waitUntil(sendCampaignById({
        campaignId: auth.revision.id, workerRevision: auth.revision.updated,
        supabase, backgroundOnly: true, maxProcessingTimeMs: 70_000,
        maxRecipientsPerRun: 64, sendBatchSize: 100
    }).then(result => {
        console.info('Paced slice finished', { status: result.status, processed: Number(result.body.processed || 0) });
    }).catch(() => { console.error('Paced slice interrupted. Saved work remains scheduled.'); })
        .finally(() => { busy = false; }));
    return response(202);
});
