import type { BrowserJob } from './browser-preparation';

/** One task per worker. A failure requests the original path before any write takes place. */
export function prepareInBrowser(job: BrowserJob, signal?: AbortSignal): Promise<Blob | string | null> {
    return new Promise(resolve => {
        if (typeof Worker === 'undefined' || signal?.aborted) return resolve(null);
        let worker: Worker | undefined;
        const abort = () => finish(null);
        const finish = (result: Blob | string | null) => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
            worker?.terminate();
            resolve(result);
        };
        const timer = setTimeout(abort, job.kind === 'export' ? 45_000 : job.kind === 'photo' ? 8000 : 1500);
        try {
            worker = new Worker(new URL('./preparation.worker.ts', import.meta.url), { type: 'module' });
            worker.onmessage = event => finish(event.data);
            worker.onerror = worker.onmessageerror = abort;
            signal?.addEventListener('abort', abort, { once: true });
            worker.postMessage(job);
        } catch { abort(); }
    });
}
