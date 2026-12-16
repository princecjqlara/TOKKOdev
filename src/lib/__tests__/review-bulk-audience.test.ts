import { afterEach, describe, expect, it, vi } from 'vitest';
import { postReviewedCampaign } from '../review-bulk-audience';

afterEach(() => vi.unstubAllGlobals());
describe('unavailable contact review', () => {
    it.each([true, false])('only submits a confirmed count if accepted (%s)', async accept => {
        const confirm = vi.fn().mockReturnValue(accept);
        vi.stubGlobal('window', { confirm });
        const fetch = vi.fn().mockResolvedValueOnce(Response.json({ code: 'review_unavailable', unavailableCount: 17 }, { status: 409 }))
            .mockResolvedValueOnce(Response.json({ campaign: {} }));
        vi.stubGlobal('fetch', fetch);
        const response = await postReviewedCampaign('/campaigns', { pageId: 'p' }, true);
        expect(confirm).toHaveBeenCalledOnce();
        expect(fetch).toHaveBeenCalledTimes(accept ? 2 : 1);
        if (accept) {
            expect(response?.status).toBe(200);
            expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ pageId: 'p', reviewUnavailable: true, confirmedUnavailable: 17 });
        } else expect(response).toBeNull();
    });
    it.each([409, 503])('never resubmits other errors (%s)', async status => {
        const fetch = vi.fn().mockResolvedValue(Response.json({ duplicate: true }, { status }));
        vi.stubGlobal('fetch', fetch);
        const response = await postReviewedCampaign('/campaigns', {}, true);
        expect(await response?.json()).toEqual({ duplicate: true });
        expect(fetch).toHaveBeenCalledOnce();
    });
});
