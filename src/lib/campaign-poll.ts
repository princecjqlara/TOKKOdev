import type { Campaign } from '@/types';

/** Preserve the normal cadence whenever any campaign is runnable. */
export function campaignPollDelay(items: Campaign[], normal: number, now: number) {
    let delay = 60_000;
    let pending = false;
    for (const item of items) {
        if (item.status !== 'sending' && item.status !== 'scheduled') continue;
        pending = true;
        const due = Date.parse((item.status === 'scheduled' ? item.scheduled_at : item.next_attempt_at) || '');
        if (!Number.isFinite(due) || due <= now) return normal;
        delay = Math.min(delay, due - now);
    }
    return pending ? delay : normal;
}

/** Never merge different Pages, new rows, edited drafts, or reordered lists. */
export function mergeCampaignProgress(previous: Campaign[], fresh: Campaign[]) {
    if (previous.length !== fresh.length) return null;
    const merged: Campaign[] = [];
    for (let i = 0; i < fresh.length; i++) {
        const row = fresh[i], old = previous[i];
        if (row.id !== old.id || row.page_id !== old.page_id || row.status !== old.status ||
            (row.updated_at !== old.updated_at && (row.status !== 'sending' || row.is_loop))) return null;
        merged.push({ ...old, ...row });
    }
    return merged;
}
