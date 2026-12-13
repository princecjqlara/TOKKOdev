import { expect, it, vi } from 'vitest';
import { createImportInquiryWriter } from '../import-inquiry-batch';

it('saves 100 contacts in three requests with a separate receipt for each contact', async () => {
    const rpc = vi.fn(async (_name, { p_groups }) => ({
        data: p_groups.map((g: { contact: string }) => g.contact !== '4'), error: null
    }));
    const save = createImportInquiryWriter({ rpc } as any, 'page');
    const results = await Promise.allSettled(Array.from({ length: 100 }, (_, i) => save(String(i), [])));
    expect(rpc.mock.calls.map(([, args]) => [args.p_page, args.p_groups.length])).toEqual([['page', 40], ['page', 40], ['page', 20]]);
    expect(rpc.mock.calls.every(([name]) => name === 'tokko_import_inquiry_groups')).toBe(true);
    expect(results.flatMap((result, i) => result.status === 'rejected' ? [i] : [])).toEqual([4]);
});

it('bounds the number of events even for long histories', async () => {
    const rpc = vi.fn(async (_name, { p_groups }) => ({ data: p_groups.map(() => true), error: null }));
    const save = createImportInquiryWriter({ rpc } as any, 'page');
    await Promise.all(Array.from({ length: 10 }, (_, i) => save(String(i), Array(100).fill({}))));
    expect(rpc.mock.calls.map(([, args]) => args.p_groups.length)).toEqual([8, 2]);
});

it('rejects every affected caller on transport failure and can process the next batch', async () => {
    const rpc = vi.fn().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue({ data: [true], error: null });
    const save = createImportInquiryWriter({ rpc } as any, 'page');
    const results = await Promise.allSettled([save('a', []), save('b', [])]);
    expect(results.map(result => result.status)).toEqual(['rejected','rejected']);
    await expect(save('c', [])).resolves.toBeUndefined();
});
