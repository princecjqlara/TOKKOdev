import { expect, it, vi } from 'vitest';
import { createImportInquiryWriter } from '../import-inquiry-batch';

it('batches a Page in tens and gives each contact its own receipt', async () => {
    const rpc = vi.fn(async (_name, { p_groups }) => ({
        data: p_groups.map((g: { contact: string }) => g.contact !== '4'), error: null
    }));
    const save = createImportInquiryWriter({ rpc } as any, 'page');
    const results = await Promise.allSettled(Array.from({ length: 13 }, (_, i) => save(String(i), [])));
    expect(rpc.mock.calls.map(([, args]) => [args.p_page, args.p_groups.length])).toEqual([['page', 10], ['page', 3]]);
    expect(results.flatMap((result, i) => result.status === 'rejected' ? [i] : [])).toEqual([4]);
});

it('rejects every affected caller on transport failure and can process the next batch', async () => {
    const rpc = vi.fn().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue({ data: [true], error: null });
    const save = createImportInquiryWriter({ rpc } as any, 'page');
    const results = await Promise.allSettled([save('a', []), save('b', [])]);
    expect(results.map(result => result.status)).toEqual(['rejected','rejected']);
    await expect(save('c', [])).resolves.toBeUndefined();
});
