import { gzip } from 'node:zlib';
import { promisify } from 'node:util';

const compress = promisify(gzip);
export const MAX_EXPORT_CHUNK_BYTES = 45 * 1024 * 1024;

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

/** Decode as a stream so downloading a large export does not buffer its entire
 * uncompressed contents. Old plain CSV objects remain readable. */
export async function exportChunkStream(blob: Blob): Promise<ReadableStream<Uint8Array>> {
    if (blob.size > MAX_EXPORT_CHUNK_BYTES) throw new Error('Stored export chunk exceeds its safe size.');
    const signature = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
    const stream = signature[0] === 0x1f && signature[1] === 0x8b
        ? blob.stream().pipeThrough(new DecompressionStream('gzip')) : blob.stream();
    let bytes = 0;
    return stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
            bytes += chunk.byteLength;
            if (bytes > MAX_EXPORT_CHUNK_BYTES) throw new Error('Decoded export chunk exceeds its safe size.');
            controller.enqueue(chunk);
        }
    }));
}
