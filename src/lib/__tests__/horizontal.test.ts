import { describe, expect, it, vi } from 'vitest';
import { horizontalBucket, horizontalContacts } from '../shards/horizontal.mjs';

const page = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const id = (i: number) => '11111111-2222-3333-4444-' + String(i).padStart(12, '0');
const getId = (row: {id: string}) => row.id;
function resolve(psid: string) {
    const bucket = horizontalBucket(page, psid);
    return { psid, bucket, epoch: 7, node: bucket < 2048 ? 'primary' : 'db2' };
}
function contact(i: number, psid: string, last_interaction_at: string | null = null) {
    return { id: id(i), page_id: page, psid, last_interaction_at, bucket: horizontalBucket(page, psid), epoch: 7 };
}
const a = contact(1, 'a', '2026-12-01T23:00:00.123456Z');
const b = contact(2, 'b', '2026-12-01T23:00:00.123457Z');
const c = contact(3, 'c', '2026-12-02T07:00:00.123456+08:00');
const d = contact(4, '01');
const data = (node: string) => node === 'primary' ? [a, d] : [b, c];
function fixture() {
    const adapters = {
        stores: vi.fn().mockResolvedValue(['primary', 'db2']),
        resolve: vi.fn(async (_page: string, psids: string[]) => psids.map(resolve).reverse()),
        upsert: vi.fn(async (node: string, _page: string, rows: typeof a[]) =>
            data(node).filter(row => rows.some(input => input.psid === row.psid))),
        byIds: vi.fn(async (node: string, _page: string, ids: string[]) =>
            data(node).filter(row => ids.includes(row.id))),
        list: vi.fn(async (node: string, _page: string, { limit }: { limit: number }) =>
            ({ rows: data(node).slice(0, limit), count: 2 }))
    };
    return { adapters, contacts: horizontalContacts({ page_id: page }, adapters) };
}

describe('horizontal contact ownership', () => {
    it('matches 12-bit PostgreSQL md5 prefixes without normalizing the PSID', () => {
        expect(horizontalBucket(page.toUpperCase(), 'a')).toBe(1657);
        expect(horizontalBucket(page, 'a ')).toBe(1311);
        expect(horizontalBucket(page, '01')).toBe(268);
        expect(horizontalBucket(page, '1')).toBe(3791);
        expect(horizontalBucket(page, 'é')).toBe(3103);
    });

    it('requires a Page binding and rejects routing hints or conflicting inputs before I/O', async () => {
        const { adapters, contacts } = fixture();
        expect(() => horizontalContacts(page, adapters)).toThrow('Authorized Page');
        expect(() => horizontalContacts({ page_id: 'invalid' }, adapters)).toThrow('Authorized Page');
        for (const row of [{ psid: '' }, { psid: 'b', node: 'primary' }, { psid: 'b', bucket: 1 },
            { psid: 'b', epoch: 1 }, { psid: 'b', page_id: id(9) }, { psid: 'b', id: b.id }, { psid: 'a' }]) {
            await expect(contacts.upsert([{ psid: 'a' }, row])).rejects.toThrow();
        }
        await expect(contacts.byIds([a.id, a.id])).rejects.toThrow();
        expect(adapters.resolve).not.toHaveBeenCalled();
        expect(adapters.stores).not.toHaveBeenCalled();
        expect(adapters.upsert).not.toHaveBeenCalled();
    });

    it('writes by coordinator owner and returns results in input order without routing fields', async () => {
        const { adapters, contacts } = fixture();
        const rows = await contacts.upsert([{ psid: 'c' }, { psid: 'a', name: 'A' }, { psid: 'b' }]);
        expect(adapters.upsert).toHaveBeenCalledTimes(2);
        expect(adapters.upsert).toHaveBeenCalledWith('primary', page, [
            { psid: 'a', name: 'A', page_id: page, bucket: 1657, epoch: 7 }
        ]);
        expect(adapters.upsert).toHaveBeenCalledWith('db2', page, [
            { psid: 'c', page_id: page, bucket: 2273, epoch: 7 },
            { psid: 'b', page_id: page, bucket: 2551, epoch: 7 }
        ]);
        expect(rows.map(getId)).toEqual([c.id, a.id, b.id]);
        expect(rows[0]).not.toHaveProperty('bucket');
        expect(rows[0]).not.toHaveProperty('epoch');
    });

    it('bounds coordinator calls, writes and bulk lookups to 500 rows per request', async () => {
        const { adapters, contacts } = fixture();
        const rows = Array.from({ length: 501 }, (_, i) => contact(i, String(i)));
        adapters.stores.mockResolvedValue(['primary']);
        adapters.resolve.mockImplementation(async (_, psids) => psids.map(psid => ({ ...resolve(psid), node: 'primary' })));
        adapters.upsert.mockImplementation(async (_, __, batch) => batch.map(row => rows[Number(row.psid)]));
        adapters.byIds.mockImplementation(async (_, __, ids) => rows.filter(row => ids.includes(row.id)));
        const saved = await contacts.upsert(rows.map(({ psid }) => ({ psid })));
        expect(await contacts.byIds(rows.map(getId))).toEqual(saved);
        expect(adapters.resolve.mock.calls.map(call => call[1].length)).toEqual([500, 1, 500, 1, 500, 1]);
        expect(adapters.upsert.mock.calls.map(call => call[2].length)).toEqual([500, 1]);
        expect(adapters.byIds.mock.calls.map(call => call[2].length)).toEqual([500, 1]);
    });

    it('checks the whole assignment before writing any group', async () => {
        const { adapters, contacts } = fixture();
        const first = resolve('a');
        const second = resolve('b');
        for (const routes of [[first], [first, first], [first, { ...second, bucket: 0 }],
            [first, { ...second, epoch: 0 }], [first, { ...second, node: 'missing' }]]) {
            adapters.resolve.mockResolvedValueOnce(routes);
            await expect(contacts.upsert([{ psid: 'a' }, { psid: 'b' }])).rejects.toThrow();
        }
        expect(adapters.upsert).not.toHaveBeenCalled();
    });

    it('does not reroute failed writes or expose upstream details', async () => {
        const { adapters, contacts } = fixture();
        adapters.upsert.mockRejectedValueOnce(new Error('private upstream data'));
        await expect(contacts.upsert([{ psid: 'b' }])).rejects.toThrow('Contact owner unavailable or inconsistent.');
        expect(adapters.upsert).toHaveBeenCalledTimes(1);
        expect(adapters.upsert.mock.calls[0][0]).toBe('db2');
    });

    it('waits for in-flight sibling writes before reporting a failure', async () => {
        const { adapters, contacts } = fixture();
        let finished = false;
        adapters.upsert.mockRejectedValueOnce(new Error('offline')).mockImplementationOnce(async () => {
            await new Promise(resolve => setImmediate(resolve));
            finished = true;
            return [b];
        });
        await expect(contacts.upsert([{ psid: 'a' }, { psid: 'b' }])).rejects.toThrow();
        expect(finished).toBe(true);
    });

    it('rejects stale epochs, ownership changes, incomplete and invalid write receipts', async () => {
        const { adapters, contacts } = fixture();
        for (const result of [[], [b], [{ ...a, epoch: 6 }], [{ ...a, bucket: 0 }], [{ ...a, page_id: id(9) }]]) {
            adapters.upsert.mockResolvedValueOnce(result);
            await expect(contacts.upsert([{ psid: 'a' }])).rejects.toThrow();
        }
        adapters.resolve.mockResolvedValueOnce([resolve('a')]).mockResolvedValueOnce([{ ...resolve('a'), epoch: 8 }]);
        await expect(contacts.upsert([{ psid: 'a' }])).rejects.toThrow();
    });

    it('merges scoped prefixes newest first, preserving microseconds, nulls last and ID ties', async () => {
        const { adapters, contacts } = fixture();
        const result = await contacts.list({ offset: 1, size: 2, search: 'Ada' });
        expect(result.count).toBe(4);
        expect(result.data.map(getId)).toEqual([a.id, c.id]);
        for (const node of ['primary', 'db2']) {
            expect(adapters.list).toHaveBeenCalledWith(node, page, { limit: 3, search: 'Ada' });
        }
        expect((await contacts.list({ size: 1 })).data[0].id).toBe(b.id);
        expect((await contacts.list()).data.map(getId)).toEqual([b.id, a.id, c.id, d.id]);
    });

    it('rejects invalid pagination, truncated, misordered or unavailable prefixes and store changes', async () => {
        const { adapters, contacts } = fixture();
        for (const args of [{ size: 0 }, { offset: -1 }, { offset: 1000 }, { search: 'x'.repeat(121) }]) {
            await expect(contacts.list(args)).rejects.toThrow();
        }
        expect(adapters.list).not.toHaveBeenCalled();
        for (const rows of [[b], [c, b], [b, { ...c, last_interaction_at: 'invalid' }], [b, a]]) {
            adapters.list.mockResolvedValueOnce({ rows, count: 2 });
            await expect(contacts.list()).rejects.toThrow();
        }
        adapters.list.mockRejectedValueOnce(new Error('offline'));
        await expect(contacts.list()).rejects.toThrow();
        adapters.stores.mockResolvedValueOnce(['primary', 'db2']).mockResolvedValueOnce(['primary']);
        await expect(contacts.list()).rejects.toThrow();
    });

    it('binds bulk IDs to the Page and rejects missing, extra, duplicate, stale and misrouted rows', async () => {
        const { adapters, contacts } = fixture();
        const ids = [d.id, b.id, a.id];
        expect((await contacts.byIds(ids)).map(getId)).toEqual(ids);
        expect(adapters.byIds).toHaveBeenCalledWith('db2', page, ids);
        expect(adapters.byIds).toHaveBeenCalledWith('primary', page, ids);
        for (const rows of [[], [a], [c], [b, b], [{ ...b, page_id: id(9) }], [{ ...b, epoch: 8 }],
            [{ ...b, bucket: 2 }], [{ ...b, psid: a.psid, bucket: a.bucket }]]) {
            adapters.byIds.mockResolvedValueOnce(rows);
            await expect(contacts.byIds(ids)).rejects.toThrow();
        }
        adapters.byIds.mockResolvedValueOnce([a]).mockResolvedValueOnce([b, d]);
        await expect(contacts.byIds(ids)).rejects.toThrow();
    });
});
