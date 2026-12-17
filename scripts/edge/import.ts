import { createClient } from '@supabase/supabase-js';
import { processContactImport } from '../../src/lib/contact-import';
import { importOrigin, importWorker, verifyImportRequest } from '../../src/lib/import-dispatch';

declare const Deno: {
    env: { get(name: string): string | undefined };
    serve(fn: (request: Request) => Promise<Response>): void;
};
declare const EdgeRuntime: { waitUntil(job: Promise<void>): void };

const keys = Object.values<string>(JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}'));
const headers = { 'x-tokko-worker': importWorker, 'cache-control': 'no-store' };
const reply = (status: number) => new Response(null, { status, headers });
const boot = Date.now();
let busy = false;
let lastAccepted = 0;

Deno.serve(async request => {
    if (Deno.env.get('SUPABASE_URL') !== importOrigin) return reply(503);
    const key = verifyImportRequest(request, keys);
    if (!key) return reply(401);
    const supabase = createClient(importOrigin, key, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    });
    if (request.method === 'GET') {
        const { error } = await supabase.from('page_contact_imports').select('status,processed_count').limit(0);
        return reply(error ? 503 : 204);
    }
    const issued = Number(request.headers.get('x-tokko-issued'));
    if (issued <= lastAccepted) return reply(202);
    if (busy || Date.now() - boot > 85_000) return reply(409);
    busy = true;
    lastAccepted = issued;
    EdgeRuntime.waitUntil(processContactImport({ supabase }).then(result => {
        console.info('Import slice finished', { synced: result.synced, idle: !!result.idle, tagFailures: result.tagFailures || 0 });
    }).catch(() => {
        console.error('Import slice interrupted. Check the saved checkpoint.');
    }).finally(() => { busy = false; }));
    return reply(202);
});
