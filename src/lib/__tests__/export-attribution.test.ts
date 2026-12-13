import { describe, expect, it, vi } from 'vitest';
import { lookupExportAttribution } from '../export-attribution';

function mockAttribution(code: string) {
    const ids = vi.fn().mockResolvedValue({ data: [{ message_id: 'one' }], error: null });
    const page = vi.fn().mockReturnValue({ in: ids });
    const from = vi.fn().mockReturnValue({ select: () => ({ eq: page }) });
    const rpc = vi.fn().mockResolvedValue({ error: { code } });
    const db = { rpc, from } as unknown as Parameters<typeof lookupExportAttribution>[0];
    return { db, from, page, ids };
}

describe('export attribution during migration', () => {
    it('keeps the authorized Page and IDs on a missing-RPC fallback', async () => {
        const { db, page, ids } = mockAttribution('PGRST202');
        expect(await lookupExportAttribution(db, 'p', ['one'])).toEqual([{ message_id: 'one' }]);
        expect(page).toHaveBeenCalledWith('page_id', 'p');
        expect(ids).toHaveBeenCalledWith('message_id', ['one']);
    });

    it('does not fall back on an access error', async () => {
        const { db, from } = mockAttribution('42501');
        await expect(lookupExportAttribution(db, 'p', ['one'])).rejects.toMatchObject({ code: '42501' });
        expect(from).not.toHaveBeenCalled();
    });
});
