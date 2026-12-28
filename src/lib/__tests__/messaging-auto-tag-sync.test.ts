import { afterEach, describe, expect, it, vi } from 'vitest';
import { createContactMessagingAutoTagger } from '../messaging-auto-tag-sync';

function fixture() {
    let contactReads = 0;
    const contact = { id: 'contact', psid: 'person', last_inbound_at: new Date().toISOString() };
    const assignments: unknown[] = [];
    const db: any = {
        rpc: vi.fn().mockResolvedValue({ data: { accepted: 1 }, error: null }),
        from: vi.fn((table: string) => {
            const query: any = {
                select: () => query, eq: () => query, in: () => query,
                maybeSingle: async () => { contactReads++; return { data: contact, error: null }; },
                upsert: async (rows: unknown[]) => { assignments.push(...rows); return { error: null }; },
                then: (resolve: any) => { if (table === 'contacts') contactReads++; return Promise.resolve({ data: [contact], error: null }).then(resolve); }
            };
            return query;
        })
    };
    const tagger = createContactMessagingAutoTagger(db, { id: 'page', fb_page_id: 'fb-page' },
        { qualified: 'qualified', converted: 'converted', unqualified: 'unqualified', lost: 'lost' });
    const messages = [{ id: 'message', from: { id: 'fb-page' }, message: 'Lead stage set to Qualified', created_time: new Date().toISOString() }];
    return { db, tagger, messages, assignments, reads: () => contactReads };
}

describe('Page-scoped contact reuse', () => {
    afterEach(() => vi.unstubAllEnvs());
    it('routes stage tags to the saved contact without changing inquiry capture', async () => {
        vi.stubEnv('TOKKO_HORIZONTAL_OWNERS', '1');
        const f = fixture();
        f.db.rpc.mockResolvedValueOnce({ data: { accepted: 1 }, error: null })
            .mockResolvedValueOnce({ data: [], error: null });
        expect(await f.tagger('person', f.messages)).toBe(true);
        expect(f.db.rpc).toHaveBeenNthCalledWith(2, 'tokko_horizontal_upsert_children', {
            p_relation: 'contact_tags', p_ignore_duplicates: true,
            p_rows: [{ contact_id: 'contact', tag_id: 'qualified' }]
        });
        expect(f.assignments).toEqual([]);
    });
    it('keeps tag-only stage echoes separate from ordered, timestamped inquiry events', async () => {
        const f = fixture();
        const at = '2026-12-17T02:00:00Z';
        expect(await f.tagger('person', [
            { from: { id: 'fb-page' }, message: 'Lead stage set to Lost' },
            { id: 'stage', from: { id: 'fb-page' }, message: 'Lead stage set to Converted', created_time: at },
            { id: 'in', from: { id: 'person' }, message: 'Lead stage set to Qualified', created_time: '2026-12-17T09:59:59+08:00' },
            { id: 'reply', from: { id: 'fb-page' }, message: 'reply', created_time: at },
        ])).toBe(true);
        expect(f.db.rpc.mock.calls[0][1].p_events).toMatchObject([
            { message_id: 'in', kind: 'inbound' },
            { message_id: 'stage', kind: 'stage', stage: 'converted' },
            { message_id: 'reply', kind: 'outbound' }
        ]);
        expect(f.assignments).toEqual(['lost', 'converted'].map(tag_id => ({ contact_id: 'contact', tag_id })));
    });
    it('keeps at most ten tag writes in flight and isolates a failed assignment', async () => {
        const f = fixture();
        const original = f.db.from.getMockImplementation();
        let active = 0, peak = 0, calls = 0;
        f.db.from.mockImplementation((table: string) => table !== 'contact_tags' ? original(table) : {
            upsert: async () => {
                const ordinal = ++calls;
                peak = Math.max(peak, ++active);
                await new Promise(resolve => setImmediate(resolve));
                active--;
                if (ordinal === 3) throw new Error('assignment failed');
                return { error: null };
            }
        });
        const outcomes = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => f.tagger(String(i), f.messages)));
        expect(peak).toBe(10);
        expect(calls).toBe(40);
        expect(outcomes.filter(row => row.status === 'rejected')).toHaveLength(1);
    });
    it('shares one contact lookup between inquiry capture and stage tagging', async () => {
        const f = fixture();
        expect(await f.tagger('person', f.messages)).toBe(true);
        expect(f.reads()).toBe(1);
        expect(f.db.rpc).toHaveBeenCalledWith('record_tokko_inquiry_events', expect.objectContaining({ p_page: 'page', p_contact: 'contact' }));
        expect(f.assignments).toEqual([{ contact_id: 'contact', tag_id: 'qualified' }]);
    });
    it('uses the Page-scoped import receipt without another gateway read', async () => {
        const f = fixture();
        await f.tagger.primeContacts(['person'], [{ psid: 'person', id: 'saved', last_inbound_at: new Date().toISOString() }]);
        expect(await f.tagger('person', f.messages)).toBe(true);
        expect(f.reads()).toBe(0);
        expect(f.assignments).toEqual([{ contact_id: 'saved', tag_id: 'qualified' }]);
    });
    it('resolves an imported batch once and uses the saved contact for each consumer', async () => {
        const f = fixture();
        await f.tagger.primeContacts(['person', 'person']);
        await f.tagger('person', f.messages);
        await f.tagger('person', f.messages);
        expect(f.reads()).toBe(1);
    });
    it('does not share a previous invocation’s contacts or perform reads for empty histories', async () => {
        const f = fixture();
        await f.tagger('person', []);
        expect(f.reads()).toBe(0);
        await f.tagger('person', f.messages);
        const next = fixture();
        await next.tagger('person', next.messages);
        expect(next.reads()).toBe(1);
    });
});
