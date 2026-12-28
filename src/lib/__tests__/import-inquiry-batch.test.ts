import { afterEach, expect, it, vi } from 'vitest';
import { createImportInquiryWriter, createImportTagWriter } from '../import-inquiry-batch';

afterEach(() => vi.unstubAllEnvs());

it('isolates deleted tags through the owner RPC and never retries a missing receipt on the view', async () => {
    vi.stubEnv('TOKKO_HORIZONTAL_OWNERS', '1');
    const from = vi.fn();
    const rpc = vi.fn().mockImplementation(async (_name, { p_rows }) => ({
        data: [], error: p_rows.some((row: { tag_id: string }) => row.tag_id === 'removed') ? { code: '23503' } : null
    }));
    const save = createImportTagWriter({ from, rpc } as never);
    const batch = () => Promise.allSettled(['one', 'removed'].map(tag_id => save([{ contact_id: 'c', tag_id }])));
    expect((await batch()).map(result => result.status)).toEqual(['fulfilled', 'rejected']);
    expect(rpc).toHaveBeenNthCalledWith(1, 'tokko_horizontal_upsert_children', {
        p_relation: 'contact_tags', p_ignore_duplicates: true,
        p_rows: [{ contact_id: 'c', tag_id: 'one' }, { contact_id: 'c', tag_id: 'removed' }]
    });
    rpc.mockClear().mockResolvedValueOnce({ data: null, error: null });
    expect((await batch()).every(result => result.status === 'rejected')).toBe(true);
    expect(rpc).toHaveBeenCalledOnce();
    expect(from).not.toHaveBeenCalled();
});

it('coalesces 100 import tag assignments into three bounded idempotent writes', async () => {
    const upsert = vi.fn().mockResolvedValue({ error: null });
    const save = createImportTagWriter({ from: () => ({ upsert }) } as never);
    const rows = Array.from({ length: 100 }, (_, i) => ({ contact_id: String(i), tag_id: 'stage' }));
    await Promise.all(rows.map(row => save([row])));
    expect(upsert.mock.calls.map(([batch]) => batch.length)).toEqual([40, 40, 20]);
    expect(upsert.mock.calls.flatMap(([batch]) => batch)).toEqual(rows);
    expect(upsert.mock.calls[0][1]).toEqual({ onConflict: 'contact_id,tag_id', ignoreDuplicates: true });
});

it('isolates foreign key failures without multiplying transport failures', async () => {
    const upsert = vi.fn(async (rows: { contact_id: string }[]) => ({
        error: rows.some(row => row.contact_id === 'removed') ? { code: '23503' } : null
    }));
    const save = createImportTagWriter({ from: () => ({ upsert }) } as never);
    const batch = () => Promise.allSettled(['one', 'removed', 'three'].map(contact_id => save([{ contact_id, tag_id: 't' }])));
    expect((await batch()).map(result => result.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    upsert.mockClear().mockRejectedValueOnce(Error('timeout'));
    expect((await batch()).every(result => result.status === 'rejected')).toBe(true);
    expect(upsert).toHaveBeenCalledOnce();
});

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
