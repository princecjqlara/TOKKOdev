import type { Campaign } from '@/types';

type DeliverySlice = {
    partial?: unknown;
    paused?: unknown;
    cancelled?: unknown;
    queued?: unknown;
    retryable?: unknown;
    remaining?: unknown;
    processed?: unknown;
    nextAttemptAt?: unknown;
};

// Both bulk-send screens must yield to the durable worker when delivery is
// deferred. In particular, an HTTP 200 queued response is not another slice.
export function shouldContinueCampaignDelivery(slice: DeliverySlice, now = Date.now()): boolean {
    return Boolean(slice.partial) && Number(slice.remaining) > 0 &&
        !slice.paused && !slice.cancelled && !slice.queued && !slice.retryable &&
        !(typeof slice.nextAttemptAt === 'string' && Date.parse(slice.nextAttemptAt) > now);
}

type DeliveryCampaign = Pick<Campaign,
    'status' | 'is_loop' | 'background_delivery_enabled' | 'next_attempt_at' | 'last_error' | 'last_error_diagnostic' | 'scheduled_at' | 'pages'
> & { use_best_time?: boolean };

export function getCampaignDeliveryState(campaign: DeliveryCampaign, now = Date.now()) {
    if (campaign.status === 'draft' && /^Stopped manually\./i.test(campaign.last_error || '')) return 'paused';
    if (campaign.status !== 'sending' && campaign.status !== 'scheduled') return campaign.status;
    if (campaign.status === 'sending' && !campaign.is_loop && !campaign.use_best_time && !campaign.scheduled_at &&
        campaign.background_delivery_enabled === false) return 'paused';
    if (campaign.status === 'sending' && Date.parse(campaign.pages?.campaign_delivery_cooldown_until || '') > now) {
        return 'rate_limited';
    }
    if (campaign.next_attempt_at && Date.parse(campaign.next_attempt_at) > now) {
        return campaign.last_error_diagnostic?.kind === 'rate_limited' || /rate limit|too many calls|\(#613\)/i.test(campaign.last_error || '')
            ? 'rate_limited' : 'retrying';
    }
    return campaign.status;
}

export function campaignProgressNote(campaign: DeliveryCampaign, now = Date.now()) {
    const state = getCampaignDeliveryState(campaign, now);
    if (state === 'paused') return 'Automatic delivery is paused. Stop this campaign to make Continue Unsent available.';
    if (state === 'rate_limited' || state === 'retrying') {
        const retry = Math.max(Date.parse(campaign.next_attempt_at || '') || 0,
            campaign.status === 'sending' ? Date.parse(campaign.pages?.campaign_delivery_cooldown_until || '') || 0 : 0);
        const reason = state === 'rate_limited' ? 'Meta has limited sending for this Page. ' : '';
        return reason + 'Automatic retry after ' + new Date(retry).toLocaleString() + '. Unsent recipients are saved. You can close this tab.';
    }
    const interval = campaign.pages?.campaign_delivery_interval_ms;
    if (state === 'sending' && !campaign.is_loop && interval && interval >= 1000) {
        return `Campaigns on this Page take turns. The current pace allows one message attempt every ${interval / 1000} ${interval === 1000 ? 'second' : 'seconds'} across the Page.`;
    }
    return 'Progress refreshes automatically.';
}
