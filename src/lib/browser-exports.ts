import type { BrowserExportRequest } from './browser-export-storage';

export function runBrowserExport(request: BrowserExportRequest, signal: AbortSignal, progress: (count: number) => void) {
    return new Promise<void>((resolve, reject) => {
        if (signal.aborted) { reject(signal.reason); return; }
        const worker = new Worker(new URL('./browser-export-worker.ts', import.meta.url));
        const close = () => {
            worker.terminate();
            signal.removeEventListener('abort', abort);
        };
        const abort = () => { close(); reject(signal.reason); };
        signal.addEventListener('abort', abort, { once: true });
        worker.onmessage = ({ data }) => {
            if (data.type === 'progress') { progress(data.count); return; }
            close();
            if (data.type === 'done') resolve();
            else reject(new Error(data.message || 'Export failed.'));
        };
        worker.onerror = () => { close(); reject(new Error('The browser export worker stopped. Please retry.')); };
        worker.postMessage(request);
    });
}
