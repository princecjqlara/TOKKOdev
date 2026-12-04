type Pending = { promise: Promise<any>; controller: AbortController; consumers: number; settled: boolean };
const pending = new Map<string, Pending>();

async function readPages(signal: AbortSignal) {
    const response = await fetch('/api/pages', { signal });
    if (!response.ok) throw new Error('Your Pages could not be loaded. Please retry.');
    return response.json();
}

/** Coalesce simultaneous layout/screen reads only. Results are never cached,
 * and another signed-in user never shares an in-flight request. */
export function loadAssignedPages(userId: string | undefined, signal: AbortSignal): Promise<any> {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (!userId) return readPages(signal);
    let entry = pending.get(userId);
    if (!entry) {
        const controller = new AbortController();
        entry = { controller, consumers: 0, settled: false, promise: Promise.resolve() };
        const current = entry;
        current.promise = readPages(controller.signal).finally(() => {
            current.settled = true;
            if (pending.get(userId) === current) pending.delete(userId);
        });
        pending.set(userId, current);
    }
    const current = entry;
    current.consumers++;
    return new Promise((resolve, reject) => {
        let finished = false;
        const release = () => {
            if (finished) return false;
            finished = true;
            signal.removeEventListener('abort', abort);
            current.consumers--;
            if (!current.consumers && !current.settled) {
                current.controller.abort();
                if (pending.get(userId) === current) pending.delete(userId);
            }
            return true;
        };
        const abort = () => { if (release()) reject(signal.reason); };
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
        current.promise.then(value => { if (release()) resolve(value); }, error => { if (release()) reject(error); });
    });
}
