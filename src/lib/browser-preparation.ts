import { exportChunkStream, MAX_BROWSER_BYTES, MAX_BROWSER_CHUNKS } from './export-chunk-reader';
import { isExportExpired } from './export-retention';

export type BrowserJob =
    | { kind: 'export'; path: string }
    | { kind: 'photo'; file: Blob }
    | { kind: 'campaign'; body: Record<string, unknown> };

// Enforce the cap while reading both the stored object and its decoded bytes.
async function boundedBlob(stream: ReadableStream<Uint8Array>, limit: number) {
    let size = 0;
    return new Response(stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
            size += chunk.byteLength;
            if (size > limit) throw new Error('Use streaming download');
            controller.enqueue(chunk);
        }
    }))).blob();
}

export async function assembleExport(path: string) {
    const response = await fetch(path + '?manifest=1', { mode: 'same-origin', cache: 'no-store' });
    if (response.status !== 200 || !response.headers.get('content-type')?.includes('application/json')) return null;
    const { urls, expiresAt } = await response.json();
    if (!Array.isArray(urls) || !urls.length || urls.length > MAX_BROWSER_CHUNKS) return null;
    const chunks: Blob[] = [];
    let remaining = MAX_BROWSER_BYTES;
    for (const url of urls) {
        if (isExportExpired(expiresAt) || typeof url !== 'string' || !url.startsWith('https://')) return null;
        const object = await fetch(url, {
            credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store'
        });
        if (object.status !== 200 || !object.body) return null;
        const stored = await boundedBlob(object.body, remaining);
        const decoded = await boundedBlob(await exportChunkStream(stored), remaining);
        if (!decoded.size) return null;
        chunks.push(decoded);
        remaining -= decoded.size;
    }
    return isExportExpired(expiresAt) ? null : new Blob(chunks, { type: 'text/csv;charset=utf-8' });
}

// Check JPEG frame dimensions before a compressed photo can allocate a large bitmap.
async function boundedJpeg(file: Blob) {
    const header = new DataView(await file.slice(0, 128 * 1024).arrayBuffer());
    if (header.byteLength < 4 || header.getUint16(0) !== 0xffd8) return false;
    for (let i = 2; i + 9 < header.byteLength;) {
        const marker = header.getUint16(i);
        const length = header.getUint16(i + 2);
        if (marker === 0xffc0 || marker === 0xffc2) {
            const pixels = header.getUint16(i + 5) * header.getUint16(i + 7);
            return pixels > 0 && pixels <= 16_000_000;
        }
        if (length < 2 || marker === 0xffda || marker < 0xff00) return false;
        i += length + 2;
    }
    return false;
}

export async function preparePhoto(file: Blob) {
    if (file.type !== 'image/jpeg' || !await boundedJpeg(file)) return file;
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    try {
        const scale = Math.min(1, 2560 / Math.max(bitmap.width, bitmap.height));
        const canvas = new OffscreenCanvas(Math.max(1, Math.round(bitmap.width * scale)),
            Math.max(1, Math.round(bitmap.height * scale)));
        const context = canvas.getContext('2d');
        if (!context) return file;
        context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        const jpeg = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
        return jpeg.type === file.type && jpeg.size > 0 && jpeg.size < file.size * 0.85 ? jpeg : file;
    } finally { bitmap.close(); }
}
