import { afterEach, expect, it, vi } from 'vitest';
import { reserveBulkSubmission, submissionFingerprint } from '../bulk-submission';
import { serializeCampaignMessageSequence } from '../campaign-message-sequence';

const base = { page: 'page', message: 'Hello', template: 'template', selection: { contacts: ['b', 'a'] } };
afterEach(() => vi.unstubAllEnvs());

it('recognizes the same send across both composers and ignores order and repeated IDs', () => {
    expect(submissionFingerprint(base)).toBe(submissionFingerprint({
        ...base, message: serializeCampaignMessageSequence([{ text: 'Hello', templateName: 'template', templateLanguage: 'en-US' }]),
        selection: { contacts: ['a', 'b', 'a'] }
    }));
    for (const diff of [{ page: 'other' }, { message: 'Other' }, { selection: { contacts: ['b'] } },
        { media: { type: 'image', url: 'https://example.com/photo' } }, { schedule: 'tomorrow' }]) {
        expect(submissionFingerprint({ ...base, ...diff })).not.toBe(submissionFingerprint(base));
    }
    expect(submissionFingerprint({ ...base, selection: { offset: 0, limit: 500 } }))
        .not.toBe(submissionFingerprint({ ...base, selection: { offset: 500, limit: 500 } }));
});

it('only releases the owning no-write preview and sends no raw message or recipients to the guard', async () => {
    vi.stubEnv('TOKKO_HORIZONTAL_OWNERS', '1');
    const rpc = vi.fn().mockResolvedValue({ data: true });
    const release = await reserveBulkSubmission({ rpc } as never, base);
    expect(rpc).toHaveBeenCalledOnce();
    const first = rpc.mock.calls[0][1];
    expect(first).toEqual({ p_fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/), p_token: expect.any(String), p_release: false });
    await release();
    expect(rpc.mock.calls[1][1]).toEqual({ ...first, p_release: true });
});

it('fails closed when the reservation is unavailable', async () => {
    vi.stubEnv('TOKKO_HORIZONTAL_OWNERS', '1');
    const rpc = vi.fn().mockResolvedValue({ error: { code: 'test' } });
    await expect(reserveBulkSubmission({ rpc } as never, base)).rejects.toMatchObject({ status: 503 });
    expect(rpc).toHaveBeenCalledOnce();
});
