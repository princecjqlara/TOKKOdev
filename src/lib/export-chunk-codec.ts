import { MAX_EXPORT_CHUNK_BYTES } from './export-chunk-reader';
export { MAX_EXPORT_CHUNK_BYTES, exportChunkStream } from './export-chunk-reader';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';

const compress = promisify(gzip);

/** Small chunks remain plain CSV. Existing and compressed chunks can coexist
 * in a resumed job without changing its cursor, filenames, or download format. */
export async function encodeExportChunk(csv: string | Uint8Array) {
    const plain = typeof csv === 'string' ? Buffer.from(csv, 'utf8') : Buffer.from(csv.buffer, csv.byteOffset, csv.byteLength);
    if (plain.byteLength > MAX_EXPORT_CHUNK_BYTES) throw new Error('Export chunk exceeds its safe size.');
    if (plain.byteLength < 1024) return { body: plain, contentType: 'text/csv' };
    const compressed = await compress(plain, { level: 3 });
    return compressed.byteLength < plain.byteLength
        ? { body: compressed, contentType: 'application/gzip' }
        : { body: plain, contentType: 'text/csv' };
}
