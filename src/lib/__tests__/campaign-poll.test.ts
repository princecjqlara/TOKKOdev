import { expect, it } from 'vitest';
import type { Campaign } from '@/types';
import { campaignPollDelay, mergeCampaignProgress, nextProgressPoll } from '../campaign-poll';

const now = Date.now();
it('backs off idle views to one request per minute and resets immediately on changes', () => {
    let poll = nextProgressPoll(null, 'same', now);
    for (const delay of [5000, 10000, 10000, 10000, 20000, 40000, 60000, 60000]) {
        expect(poll.next).toBe(now + delay);
        poll = nextProgressPoll(poll, 'same', now);
    }
    expect(nextProgressPoll(poll, 'changed', now).next).toBe(now + 5000);
    expect(nextProgressPoll(poll, 'changed', now, 10000).next).toBe(now + 10000);
});
const item = { id: '1', page_id: 'p', message_text: 'saved text', status: 'sending', sent_count: 3 } as Campaign;
const after = (delay: number) => new Date(now + delay).toISOString();
it('uses normal checks for any runnable row and wakes for the earliest known due time', () => {
    const waiting = { ...item, next_attempt_at: after(180_000) };
    const scheduled: Campaign = { ...item, status: 'scheduled', scheduled_at: after(12_000) };
    expect(campaignPollDelay([waiting], 5000, now)).toBe(60_000);
    expect(campaignPollDelay([waiting, scheduled], 5000, now)).toBe(12_000);
    expect(campaignPollDelay([waiting, item], 5000, now)).toBe(5000);
    expect(campaignPollDelay([scheduled], 5000, now + 13_000)).toBe(5000);
});
it('merges only the same active campaign and reloads on changes of scope or status', () => {
    const fresh = { id: '1', page_id: 'p', status: 'sending', sent_count: 9 } as Campaign;
    expect(mergeCampaignProgress([item], [fresh])).toEqual([{ ...item, sent_count: 9 }]);
    expect(mergeCampaignProgress([item], [{ ...fresh, page_id: 'other' }])).toBeNull();
    expect(mergeCampaignProgress([item], [{ ...fresh, status: 'draft' }])).toBeNull();
    expect(mergeCampaignProgress([item], [])).toBeNull();
});
