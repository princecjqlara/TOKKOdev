import { createServer } from 'node:http';
import { bulkHeaders, bulkReceipt, bulkWorkerConfig } from '../../src/lib/bulk-dispatch';
import { createBulkWorker } from '../../src/lib/bulk-worker';
import { sendCampaignById } from '../../src/lib/campaign-send';
import { getSupabaseAdmin } from '../../src/lib/supabase';
import { databaseRequest } from '../../src/lib/database-request';

const config = bulkWorkerConfig();
if (!config || process.env.VERCEL === '1') throw Error('Check the dedicated worker configuration.');
if (process.argv.includes('--probe')) {
    const headers = bulkHeaders(config);
    const result = await fetch(config.url, { method:'GET',headers,redirect:'error',signal:AbortSignal.timeout(3000) });
    await result.body?.cancel();
    if (result.status !== 204 || result.headers.get('x-bulk-receipt') !== bulkReceipt(config,headers['x-bulk-proof'],204)) {
        throw Error('No signed worker readiness receipt.');
    }
    console.info('Worker readiness confirmed without dispatching a campaign.');
    process.exit(0);
}
const port = Number(process.env.PORT || '8787');
if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid worker port.');
const supabase = getSupabaseAdmin();
const { error } = await databaseRequest(supabase.from('campaigns').select('id,updated_at').limit(0));
if (error) throw Error('Worker cannot read the primary campaign schema.');
if (process.argv.includes('--check')) {
    console.info('Worker configuration and primary schema checked. No listener started.');
    process.exit(0);
}

const worker = createBulkWorker(config, async revision => {
    const result = await sendCampaignById({
        campaignId: revision.id, bulkRevision: revision.updated, supabase,
        backgroundOnly: true, sendBatchSize: 100, maxProcessingTimeMs: 210_000
    });
    console.info('Bulk task finished', { status:result.status, skipped:Boolean(result.body.skipped),
        processed:Number(result.body.processed || 0), partial:Boolean(result.body.partial) });
});

// Only a local reverse proxy should expose the signed endpoint over HTTPS.
const server = createServer({ maxHeaderSize:8192, requestTimeout:5000 }, (request,response) => {
    response.setHeader('cache-control','no-store');
    if (request.url !== '/v1/bulk' || request.headers['transfer-encoding'] ||
        Number(request.headers['content-length'] || 0) !== 0) {
        response.writeHead(400).end();
        return;
    }
    const headers = new Headers();
    for (const name of ['x-bulk-time','x-bulk-campaign','x-bulk-revision','x-bulk-proof']) {
        const field = request.headers[name];
        if (typeof field === 'string') headers.set(name,field);
    }
    const result = worker.handle(request.method || '',headers);
    if ('receipt' in result) response.setHeader('x-bulk-receipt',result.receipt);
    response.writeHead(result.status).end();
});
server.listen(port,'127.0.0.1',() => console.info('Bulk worker listening on loopback.'));
const shutdown = async () => {
    server.close();
    await worker.drain();
    console.info('Bulk worker drained.');
};
process.once('SIGTERM',shutdown);
process.once('SIGINT',shutdown);
