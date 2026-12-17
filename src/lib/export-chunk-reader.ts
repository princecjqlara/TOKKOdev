export const MAX_EXPORT_CHUNK_BYTES = 45 * 1024 * 1024;
export const MAX_BROWSER_CHUNKS = 12;
export const MAX_BROWSER_BYTES = 24 * 1024 * 1024;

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
