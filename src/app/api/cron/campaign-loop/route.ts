import { traceFunction, traceProgress } from '@/lib/operation-telemetry';
import { NextRequest, NextResponse } from 'next/server';
import { waitUntil } from '@vercel/functions';
import { getSupabaseAdmin } from '@/lib/supabase';
import { getPersonalizationHistory, sendMessage } from '@/lib/facebook';
import { generatePersonalizedMessage } from '@/lib/ai';
import { getNextPhilippinesScheduledAtIso } from '@/lib/philippines-time';
import { claimCampaignRecipients, finishLoopCampaignRecipient } from '@/lib/campaign-recipient-queue';
import { recordOutboundMessageEvent } from '@/lib/outbound-message-events';
import { mapConcurrentSettled } from '@/lib/concurrent-work';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// Keep external cron runs responsive by acknowledging immediately on Vercel
// and delivering between minute ticks in the background.
const BACKGROUND_BUDGET_MS = 150_000;
// A claimed chunk always runs to completion. Only claim another chunk when
// its worst case (history reads + AI call + send) still fits the budget.
const CHUNK_DEADLINE_RESERVE_MS = 75_000;
// cron-jobs.org stops waiting around the 30-second mark in development. The
// foreground reserve stays inside that budget so the dev path still delivers.
const FOREGROUND_BUDGET_MS = 8_000;
const FOREGROUND_RESERVE_MS = 6_000;
const CLAIM_CHUNK_SIZE = 5;
const RECIPIENT_CONCURRENCY = 5;
const MAX_MESSAGES_PER_CAMPAIGN_RUN = 20;
const MAX_CAMPAIGNS_PER_RUN = 3;

type LoopResults = {
    campaignsProcessed: number;
    messagesSent: number;
    messagesFailed: number;
    errors: string[];
};

type LoopCampaign = {
    id: string;
    page_id: string;
    name: string;
    created_by: string | null;
    ai_prompt: string | null;
    pages: { fb_page_id: string; access_token: string } | { fb_page_id: string; access_token: string }[];
};

async function processRecipient(
    supabase: ReturnType<typeof getSupabaseAdmin>,
    campaign: LoopCampaign,
    page: { fb_page_id: string; access_token: string },
    recipient: { contact_id: string; contact_psid: string | null; contact_name: string | null; contact_best_hour: number | null; claim_token: string }
): Promise<'sent' | 'failed'> {
    if (!recipient.contact_psid) {
        await finishLoopCampaignRecipient({
            supabase,
            campaignId: campaign.id,
            contactId: recipient.contact_id,
            claimToken: recipient.claim_token,
            success: false,
            errorMessage: 'Contact missing PSID'
        });
        return 'failed';
    }

    try {
        // Fetch conversation history for AI context
        const conversationHistory = await getPersonalizationHistory(
            page.fb_page_id, recipient.contact_psid, page.access_token, 100
        );

        // Generate AI message using conversation context
        const contactName = recipient.contact_name || 'there';
        const messageText = await generatePersonalizedMessage(
            campaign.ai_prompt || 'Just checking in with you!',
            contactName,
            conversationHistory,
            page.fb_page_id
        );

        // Send the message
        const sendResult = await sendMessage(
            page.fb_page_id,
            page.access_token,
            recipient.contact_psid,
            messageText,
            'HUMAN_AGENT'
        );
        await recordOutboundMessageEvent(supabase, {
            pageId: campaign.page_id,
            contactId: recipient.contact_id,
            messageId: sendResult.message_id,
            sourceType: 'campaign',
            sourceId: campaign.id,
            sourceName: campaign.name,
            actorUserId: campaign.created_by || null,
            messageKind: 'HUMAN_AGENT (AI loop)'
        });

        // Calculate next scheduled time at the next PH best-time hour.
        const bestHour = recipient.contact_best_hour ?? 12;
        const nextScheduledAt = getNextPhilippinesScheduledAtIso(bestHour);

        await finishLoopCampaignRecipient({
            supabase,
            campaignId: campaign.id,
            contactId: recipient.contact_id,
            claimToken: recipient.claim_token,
            success: true,
            nextScheduledAt
        });

        traceProgress({ completedUnits: 1 });
        console.log(`Sent to ${recipient.contact_name || recipient.contact_psid}`);
        return 'sent';
    } catch (sendError) {
        console.error(`Failed to send to ${recipient.contact_psid}:`, sendError);
        try {
            await finishLoopCampaignRecipient({
                supabase,
                campaignId: campaign.id,
                contactId: recipient.contact_id,
                claimToken: recipient.claim_token,
                success: false,
                errorMessage: (sendError as Error).message
            });
        } catch (finishError) {
            // The claim expires with the stale lease and the recipient is retried.
            console.error('Could not record the loop recipient failure:', finishError);
        }
        return 'failed';
    }
}

async function processCampaign(
    supabase: ReturnType<typeof getSupabaseAdmin>,
    campaign: LoopCampaign,
    results: LoopResults,
    deadline: number,
    chunkReserveMs = CHUNK_DEADLINE_RESERVE_MS
) {
    // Supabase returns pages as array, get first item
    const pagesData = campaign.pages;
    const page = Array.isArray(pagesData) ? pagesData[0] : pagesData;

    if (!page?.access_token) {
        results.errors.push(`Campaign ${campaign.id}: No page access token`);
        return;
    }

    let remaining = MAX_MESSAGES_PER_CAMPAIGN_RUN;
    let claimedAny = false;
    let drained = false;
    while (remaining > 0 && !drained && Date.now() + chunkReserveMs <= deadline) {
        let dueRecipients;
        try {
            dueRecipients = await claimCampaignRecipients({
                supabase,
                campaignId: campaign.id,
                batchSize: Math.min(CLAIM_CHUNK_SIZE, remaining),
                dueAt: new Date().toISOString()
            });
        } catch (recipientError) {
            results.errors.push(`Campaign ${campaign.id}: ${(recipientError as Error).message}`);
            return;
        }

        if (!dueRecipients?.length) {
            if (!claimedAny) console.log(`ℹ️ Campaign ${campaign.id}: No due recipients`);
            return;
        }

        claimedAny = true;
        console.log(`📨 Campaign ${campaign.id}: Processing ${dueRecipients.length} recipients`);

        const settled = await mapConcurrentSettled(dueRecipients, RECIPIENT_CONCURRENCY, recipient =>
            processRecipient(supabase, campaign, page, recipient));
        for (const result of settled) {
            if (result.status === 'fulfilled') {
                if (result.value === 'sent') results.messagesSent++; else results.messagesFailed++;
            } else {
                // Finishing a claimed recipient failed; the stale lease retries it.
                results.messagesFailed++;
                results.errors.push(`Campaign ${campaign.id}: ${(result.reason as Error)?.message || 'Recipient could not be completed'}`);
            }
        }
        remaining -= dueRecipients.length;
        // A short chunk means the due queue is drained; still update last_run_at.
        drained = dueRecipients.length < CLAIM_CHUNK_SIZE;
    }

    if (claimedAny) {
        // Update campaign last_run_at
        await supabase
            .from('campaigns')
            .update({ last_run_at: new Date().toISOString() })
            .eq('id', campaign.id);
    }
}

async function runLoop(budgetMs: number, chunkReserveMs = CHUNK_DEADLINE_RESERVE_MS): Promise<LoopResults> {
    const startTime = Date.now();
    const deadline = startTime + budgetMs;

    const supabase = getSupabaseAdmin();
    const results: LoopResults = {
        campaignsProcessed: 0,
        messagesSent: 0,
        messagesFailed: 0,
        errors: []
    };

    // Match the recipient claim's due and lease rules before limiting campaigns.
    const dueAt = new Date(startTime).toISOString();
    const staleBefore = new Date(startTime - 10 * 60_000).toISOString();
    const { data: campaigns, error: campaignError } = await supabase
        .from('campaigns')
        .select(`
            id,
            page_id,
            name,
            created_by,
            ai_prompt,
            pages(fb_page_id, access_token),
            due:campaign_recipients!inner(contact_id)
        `)
        .eq('is_loop', true)
        .eq('loop_status', 'active')
        .or(`status.eq.pending,and(status.eq.processing,claimed_at.lt.${staleBefore})`, { referencedTable: 'due' })
        .or(`scheduled_at.lte.${dueAt},next_scheduled_at.lte.${dueAt}`, { referencedTable: 'due' })
        .limit(1, { referencedTable: 'due' })
        .order('last_run_at', { ascending: true, nullsFirst: true })
        .order('id')
        .limit(MAX_CAMPAIGNS_PER_RUN);

    if (campaignError) {
        console.error('❌ Error fetching campaigns:', campaignError);
        throw campaignError;
    }

    if (!campaigns?.length) {
        console.log('ℹ️ No active loop campaigns found');
        return results;
    }

    console.log(`📋 Found ${campaigns.length} active loop campaigns`);

    // Process each campaign
    for (const campaign of campaigns) {
        // Stop before claiming work this run cannot finish
        if (Date.now() + chunkReserveMs > deadline) {
            console.warn('⏱️ Approaching time limit, stopping early');
            break;
        }

        results.campaignsProcessed++;
        await processCampaign(supabase, campaign as unknown as LoopCampaign, results, deadline, chunkReserveMs);
    }

    return results;
}

const tracedLoop = traceFunction('scheduled_delivery', runLoop, results => results.messagesSent);

// GET /api/cron/campaign-loop - Called by cron-jobs.org every minute
async function GETImplementation(_request: NextRequest) {
    if (process.env.VERCEL === '1') {
        waitUntil(tracedLoop(BACKGROUND_BUDGET_MS).catch(error => {
            console.error('Background campaign loop failed; claims expire with the stale lease:', error);
        }));
        return NextResponse.json({
            success: true,
            background: true,
            message: 'Loop campaigns are being processed.'
        });
    }

    const startTime = Date.now();
    try {
        const results = await tracedLoop(FOREGROUND_BUDGET_MS, FOREGROUND_RESERVE_MS);
        const duration = Date.now() - startTime;
        console.log(`✅ Campaign loop completed in ${duration}ms:`, results);
        return NextResponse.json({ success: true, ...results, duration });
    } catch (error) {
        console.error('❌ Campaign loop error:', error);
        return NextResponse.json(
            {
                error: 'Campaign loop failed',
                message: (error as Error).message,
                duration: Date.now() - startTime
            },
            { status: 500 }
        );
    }
}

export const GET = GETImplementation;
