import { assembleExport, preparePhoto, type BrowserJob } from './browser-preparation';

self.onmessage = async ({ data }: MessageEvent<BrowserJob>) => {
    try {
        const result = data.kind === 'export' ? await assembleExport(data.path)
            : data.kind === 'photo' ? await preparePhoto(data.file) : JSON.stringify(data.body);
        self.postMessage(result);
    } catch {
        // Do not return sensitive URLs or message text in exception details.
        self.postMessage(null);
    }
};
