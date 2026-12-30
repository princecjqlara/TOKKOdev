import { getSupabaseAdmin } from './supabase';
import { databaseRequest } from './database-request';
import { traceProgress } from './operation-telemetry';
import type { DeliveryDiagnostic } from './delivery-diagnostics';

type SupabaseAdmin = ReturnType<typeof getSupabaseAdmin>;

export type ClaimedCampaignRecipient = {
    contact_id: string;
    contact_psid: string | null;
    contact_name: string | null;
    contact_best_hour: number | null;
    claim_token: string;
};

export type CampaignDeliveryProgress = {
    sent: number;
    failed: number;
    remaining: number;
};

export type CampaignRecipientResult = {
    contact_id: string;
    success: boolean;
    error_message: string | null;
    diagnostic?: DeliveryDiagnostic;
};

function validBatch(data: unknown, batchSize: number): ClaimedCampaignRecipient[] {
    if (!Array.isArray(data) || data.length > batchSize || data.some(row =>
        typeof row?.contact_id !== 'string' || !row.contact_id || typeof row?.claim_token !== 'string' || !row.claim_token)
        || new Set(data.map(row => row.contact_id)).size !== data.length) {
        throw new Error('Database did not return a valid campaign recipient batch.');
    }
    return data as ClaimedCampaignRecipient[];
}

export async function claimCampaignSlice({ supabase, campaignId, batchSize, dueAt, includeUnscheduledRecipients = false, pageOwner }: {
    supabase: SupabaseAdmin; campaignId: string; batchSize: number; dueAt?: string; includeUnscheduledRecipients?: boolean; pageOwner?: string;
}) {
    const horizontal = process.env.TOKKO_HORIZONTAL_OWNERS === '1';
    if (horizontal && !pageOwner) throw new Error('Missing Page delivery lease.');
    const { data, error } = await databaseRequest(supabase.rpc(horizontal ? 'tokko_horizontal_claim_campaign_slice' : 'tokko_claim_campaign_slice', {
        p_campaign_id: campaignId, p_batch_size: batchSize, p_due_at: dueAt || null,
        ...(horizontal ? { p_page_owner: pageOwner } : {}),
        p_include_unscheduled: includeUnscheduledRecipients
    }));
    if (error) throw error;
    if (typeof data?.status !== 'string' || !data.status) throw new Error('Database did not return a campaign state.');
    const batch = validBatch(data.batch, batchSize);
    if (batch.some(row => row.claim_token !== batch[0].claim_token) || (batch.length && data.status !== 'sending')) {
        throw new Error('Database returned inconsistent campaign claims.');
    }
    return { status: data.status as string, batch };
}

type BulkDeliveryKey = { recipient: string; message: string };
type DispatchDecision = boolean | 'duplicate';

// Coalesce only concurrent starts for this batch. Never cache a positive
// authorization for later starts, multipart messages or provider retries.
export function createDispatchGuard(supabase: SupabaseAdmin, campaignId: string, pageOwner: string, claimToken: string,
    schedule: (check: () => Promise<void>) => Promise<void> = check => check(), attempt?: string) {
    type Start = { id: string; key?: BulkDeliveryKey; resolve: (allowed: DispatchDecision) => void };
    const ready: Start[] = [];
    let active = false;
    let denied: false | true | 'duplicate' = false;
    async function flush() {
        while (ready.length) {
            // Take the group only once any preceding checkpoint releases its lock.
            try { await schedule(checkGroup); }
            catch {
                denied = true;
                for (const start of ready.splice(0)) start.resolve(false);
            }
        }
        active = false;
    }
    async function checkGroup() {
        // A first send must acquire its own reservation. Later parts and
        // proven thread-control rejections recheck the existing hold.
        const first = !!ready[0].key;
        const boundary = ready.findIndex(item => !!item.key !== first);
        const group = ready.splice(0, Math.min(100, boundary < 0 ? ready.length : boundary));
        if (!denied) {
            try {
                const { data, error } = await databaseRequest(supabase.rpc(first
                    ? 'tokko_horizontal_check_dispatch_once' : 'tokko_horizontal_check_dispatch', {
                    p_campaign_id: campaignId, p_page_owner: pageOwner, p_claim_token: claimToken,
                    ...(first ? { p_keys: group.map(item => item.key), p_attempt: attempt } : {}),
                    p_contacts: group.map(item => item.id)
                }));
                denied = error?.code === 'TKDUP' ? 'duplicate' : Boolean(error) || data !== true;
            } catch {
                denied = true;
            }
        }
        for (const start of group) start.resolve(denied === 'duplicate' ? denied : !denied);
    }
    return (id: string, key?: BulkDeliveryKey) => new Promise<DispatchDecision>(resolve => {
        if (denied) { resolve(denied === 'duplicate' ? denied : false); return; }
        ready.push({ id, key, resolve });
        if (!active) {
            active = true;
            queueMicrotask(() => void flush());
        }
    });
}

export async function claimCampaignRecipients({
    supabase,
    campaignId,
    batchSize,
    dueAt,
    includeUnscheduledRecipients = false
}: {
    supabase: SupabaseAdmin;
    campaignId: string;
    batchSize: number;
    dueAt?: string;
    includeUnscheduledRecipients?: boolean;
}): Promise<ClaimedCampaignRecipient[]> {
    const { data, error } = await databaseRequest(supabase.rpc('claim_campaign_recipients', {
        p_campaign_id: campaignId,
        p_batch_size: batchSize,
        p_due_at: dueAt || null,
        p_include_unscheduled: includeUnscheduledRecipients
    }));

    if (error) throw error;
    return validBatch(data, batchSize);
}

export async function finishCampaignRecipient({
    supabase,
    campaignId,
    contactId,
    claimToken,
    success,
    errorMessage
}: {
    supabase: SupabaseAdmin;
    campaignId: string;
    contactId: string;
    claimToken: string;
    success: boolean;
    errorMessage?: string;
}) {
    const { data, error } = await databaseRequest(supabase.rpc('finish_campaign_recipient', {
        p_campaign_id: campaignId,
        p_contact_id: contactId,
        p_claim_token: claimToken,
        p_success: success,
        p_error_message: errorMessage || null
    }));

    if (error) throw error;
    if (data !== true) throw new Error('Recipient claim expired before completion');
}

export async function finishCampaignRecipientBatch({
    supabase,
    campaignId,
    claimToken,
    results
}: {
    supabase: SupabaseAdmin;
    campaignId: string;
    claimToken: string;
    results: CampaignRecipientResult[];
}) {
    let lastError: unknown;

    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const { data, error } = await databaseRequest(supabase.rpc('tokko_save_campaign_checkpoint', {
                p_campaign_id: campaignId,
                p_claim_token: claimToken,
                p_results: results
            }));

            if (!error && data?.completed === results.length && typeof data.status === 'string' && data.status) {
                return data.status as string;
            }
            lastError = error || new Error('Not every recipient claim was completed');
        } catch (error) {
            // Transport failures and database deadlines throw instead of
            // returning an error row. Retry saving the same claimed results.
            lastError = error;
        }
        if (attempt < 2) {
            traceProgress({ retries: 1 });
            await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
        }
    }

    throw lastError;
}

export async function releaseCampaignRecipientBatch({
    supabase,
    campaignId,
    claimToken,
    contactIds,
    attempt
}: {
    supabase: SupabaseAdmin;
    campaignId: string;
    claimToken: string;
    contactIds: string[];
    attempt?: string;
}) {
    if (contactIds.length === 0) return;

    // Keep recoverable page/template/service failures pending. The claim-token
    // guard prevents an expired worker from releasing a newer worker's claim.
    for (let offset = 0; offset < contactIds.length; offset += 100) {
        const contacts = contactIds.slice(offset, offset + 100);
        if (process.env.TOKKO_HORIZONTAL_OWNERS === '1') {
            const { data, error } = await databaseRequest(supabase.rpc(attempt
                ? 'tokko_horizontal_release_unsent' : 'tokko_horizontal_release_campaign_claims', {
                p_campaign_id: campaignId, p_claim_token: claimToken, p_contacts: contacts,
                ...(attempt ? { p_attempt: attempt } : {})
            }));
            if (error) throw error;
            // Another invocation's holds are intentionally excluded.
            if (attempt ? !Number.isInteger(data) || data < 0 || data > contacts.length : data !== contacts.length)
                throw new Error('Could not confirm claim release.');
            continue;
        }
        const { error } = await databaseRequest(supabase
            .from('campaign_recipients')
            .update({
                status: 'pending',
                claim_token: null,
                claimed_at: null,
                error_message: null
            })
            .eq('campaign_id', campaignId)
            .eq('status', 'processing')
            .eq('claim_token', claimToken)
            .in('contact_id', contacts));

        if (error) throw error;
    }
}

export async function getCampaignDeliveryProgress(
    supabase: SupabaseAdmin,
    campaignId: string
): Promise<CampaignDeliveryProgress> {
    const { data, error } = await databaseRequest(supabase.rpc('get_campaign_delivery_progress', {
        p_campaign_id: campaignId
    }));

    if (error) throw error;
    const row = Array.isArray(data) ? data[0] : data;
    const counts = [row?.sent_count, row?.failed_count, row?.remaining_count];
    if (!row || counts.some(value =>
        (typeof value !== 'number' && typeof value !== 'string') || value === '' ||
        !Number.isSafeInteger(Number(value)) || Number(value) < 0)) {
        // Missing progress is an infrastructure failure, never proof that a
        // million-recipient campaign has completed with nothing remaining.
        throw new Error('Database did not return valid campaign delivery progress.');
    }

    return {
        sent: Number(row.sent_count),
        failed: Number(row.failed_count),
        remaining: Number(row.remaining_count)
    };
}

export async function finishLoopCampaignRecipient({
    supabase,
    campaignId,
    contactId,
    claimToken,
    success,
    nextScheduledAt,
    errorMessage
}: {
    supabase: SupabaseAdmin;
    campaignId: string;
    contactId: string;
    claimToken: string;
    success: boolean;
    nextScheduledAt?: string;
    errorMessage?: string;
}) {
    const { data, error } = await databaseRequest(supabase.rpc('finish_loop_campaign_recipient', {
        p_campaign_id: campaignId,
        p_contact_id: contactId,
        p_claim_token: claimToken,
        p_success: success,
        p_next_scheduled_at: nextScheduledAt || null,
        p_error_message: errorMessage || null
    }));

    if (error) throw error;
    if (data !== true) throw new Error('Loop recipient claim expired before completion');
}
