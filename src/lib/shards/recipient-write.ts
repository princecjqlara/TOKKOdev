import { AccessError } from '../account-security';
import { databaseRequest, ownerRequestTimeout } from '../database-request';
import type { getSupabaseAdmin } from '../supabase';

type Recipient = {
    campaign_id: string;
    contact_id: string;
    status: string;
    scheduled_at?: string | null;
    next_scheduled_at?: string | null;
};

/** Only acknowledge a batch after the owner confirmed every pending recipient and schedule. */
export async function enqueueHorizontalRecipients(db: ReturnType<typeof getSupabaseAdmin>, recipients: Recipient[]) {
    if (!recipients.length) return;
    const campaign = recipients[0].campaign_id;
    if (!campaign || recipients.some(row => row.campaign_id !== campaign || row.status !== 'pending' || !row.contact_id)) {
        throw new Error('Invalid campaign recipient batch.');
    }
    const batchSize = process.env.TOKKO_HORIZONTAL_OWNERS === '1' ? 5000 : 500;
    for (let offset = 0; offset < recipients.length; offset += batchSize) {
        const rows = recipients.slice(offset, offset + batchSize).map(({ contact_id, scheduled_at, next_scheduled_at }) => ({
            contact_id,
            ...(scheduled_at != null && { scheduled_at }),
            ...(next_scheduled_at != null && { next_scheduled_at })
        }), ownerRequestTimeout('enqueue'));
        const { data, error } = await databaseRequest(db.rpc('tokko_horizontal_enqueue_recipients', {
            p_campaign: campaign, p_rows: rows
        }));
        if (error || data !== rows.length) {
            throw new AccessError(503, 'Could not confirm the full campaign audience. Please retry.');
        }
    }
}
