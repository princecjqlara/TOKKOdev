import { describe, expect, it } from 'vitest';
import { encodeExportChunk, exportChunkStream } from '../export-chunk-codec';

const decode = async (body: Uint8Array) => new Response(await exportChunkStream(new Blob([Uint8Array.from(body).buffer]))).arrayBuffer();

describe('lossless export storage', () => {
    it('keeps existing plain CSV readable and leaves small chunks uncompressed', async () => {
        const csv = 'name,message\r\n"Customer","Hello"';
        const encoded = await encodeExportChunk(csv);
        expect(encoded.contentType).toBe('text/csv');
        expect(new TextDecoder().decode(await decode(encoded.body))).toBe(csv);
    });
    it('compresses repeated CSV content and preserves quotes, newlines and Unicode byte for byte', async () => {
        const csv = 'name,message\n' + '"Customer","Salamat ₱699 — 😀\nquoted ""text"""\n'.repeat(2000);
        const encoded = await encodeExportChunk(csv);
        expect(encoded.contentType).toBe('application/gzip');
        expect(encoded.body.byteLength).toBeLessThan(Buffer.byteLength(csv) / 10);
        expect(Buffer.from(await decode(encoded.body))).toEqual(Buffer.from(csv));
    });
    it('preserves a Unicode character split between independently stored chunks', async () => {
        const original = Buffer.from('A'.repeat(2000) + '😀' + 'B'.repeat(2000));
        const left = await encodeExportChunk(original.subarray(0, 2002));
        const right = await encodeExportChunk(original.subarray(2002));
        const restored = Buffer.concat([Buffer.from(await decode(left.body)), Buffer.from(await decode(right.body))]);
        expect(restored).toEqual(original);
    });
    it('rejects corrupt gzip instead of silently returning damaged CSV', async () => {
        await expect(decode(new Uint8Array([0x1f, 0x8b, 0, 0]))).rejects.toThrow();
    });
});
