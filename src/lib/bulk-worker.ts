import { bulkReceipt, verifyBulkRequest, type BulkRevision, type BulkWorkerConfig } from './bulk-dispatch';

// Each accepted task still has to read the campaign, check its revision and
// acquire the database Page lease. This process never owns a second queue.
export function createBulkWorker(config: BulkWorkerConfig, run: (revision: BulkRevision) => Promise<void>) {
    const running = new Map<string,Promise<void>>();
    const recent = new Map<string,number>();
    let draining = false;
    return {
        handle(method: string, headers: Headers) {
            const auth = verifyBulkRequest(config,method,headers);
            if (!auth) return { status:401 };
            const reply = (status: number) => ({ status, receipt:bulkReceipt(config,auth.proof,status) });
            const now = Date.now();
            for (const [key,expires] of recent) if (expires <= now) recent.delete(key);
            const revision = auth.revision;
            const key = revision && revision.id + ':' + revision.updated;
            if (key && (running.has(key) || recent.has(key))) return reply(202);
            if (draining || running.size >= 4) return reply(409);
            if (!revision || !key) return reply(204);
            const task = Promise.resolve().then(() => run(revision))
                .catch(() => { console.error('Bulk task interrupted. Saved work remains scheduled.'); })
                .finally(() => {
                    running.delete(key);
                    // Includes both sides of the allowed clock skew.
                    recent.set(key,Date.now()+60_000);
                });
            running.set(key,task);
            return reply(202);
        },
        async drain() {
            draining = true;
            await Promise.all(running.values());
        }
    };
}
