import { NextRequest, NextResponse } from 'next/server';
import { getSessionFromRequest } from '@/lib/get-session';
import { assertReadableTagIds } from '@/lib/tag-access';
import { assertContactsOnPage } from '@/lib/page-access';
import { AccessError } from '@/lib/account-security';
import { serializeCampaignMessageSequence } from '@/lib/campaign-message-sequence';
import { chunkArray } from '@/lib/chunking';
import { getPageTemplates } from '@/lib/facebook';
import { getPhilippinesScheduledAtIso, getTomorrowPhilippinesDateParts } from '@/lib/philippines-time';
import { getSupabaseAdmin } from '@/lib/supabase';
import { readShardDetails } from '@/lib/shards/read';
import { enqueueHorizontalRecipients } from '@/lib/shards/recipient-write';
import { fetchAllSupabaseRows, SUPABASE_IN_FILTER_BATCH_SIZE } from '@/lib/supabase-pagination';
import { getUtilityTemplateParameterValidationError } from '@/lib/send-errors';
import { databaseRequest } from '@/lib/database-request';
import { getCampaignRecoveryUrl } from '@/lib/campaign-recovery';
import { DuplicateSubmission, reserveBulkSubmission } from '@/lib/bulk-submission';

export const maxDuration = 300;

type DateFilterMode = 'include' | 'exclude';
type BulkDeliveryMode = 'now' | 'best_time_next_day';

type ContactBestTimeRow = {
    id: string;
    best_contact_hour?: number | null;
    best_contact_hours?: unknown;
};

type BestContactHour = {
    hour: number;
    count?: number;
};

type ScheduledCampaignSummary = {
    id: string;
    messageNumber: number;
    scheduledAt: string;
    scheduledAtPh: string;
    recipients: number;
    templateName: string | null;
};

type CampaignRecipientInsert = {
    campaign_id: string;
    contact_id: string;
    status: 'pending';
    scheduled_at?: string;
};

type AtomicTrackedCampaignRow = {
    campaign_id: string;
    recipient_count: number;
    total_matched: number;
    audience_materialized_at: string;
};

// A 500-row batch required hundreds of sequential PostgREST requests for a
// 100k+ audience and could exhaust the route duration before materialization
// finished. Larger batches remove that network bottleneck; timeout failures
// are split automatically so an individual database statement stays bounded.
const RECIPIENT_MATERIALIZATION_BATCH_SIZE = 5000;
const MIN_RECIPIENT_MATERIALIZATION_BATCH_SIZE = 250;

function isStatementTimeoutError(error: { message?: string } | null): boolean {
    const message = error?.message?.toLowerCase() || '';
    return message.includes('statement timeout') || message.includes('57014');
}

async function insertRecipientBatch(
    supabase: ReturnType<typeof getSupabaseAdmin>,
    recipients: CampaignRecipientInsert[]
): Promise<void> {
    if (process.env.TOKKO_HORIZONTAL_OWNERS === '1') return enqueueHorizontalRecipients(supabase, recipients);
    const { error } = await supabase
        .from('campaign_recipients')
        .insert(recipients);

    if (!error) return;

    if (isStatementTimeoutError(error) && recipients.length > MIN_RECIPIENT_MATERIALIZATION_BATCH_SIZE) {
        const midpoint = Math.ceil(recipients.length / 2);
        await insertRecipientBatch(supabase, recipients.slice(0, midpoint));
        await insertRecipientBatch(supabase, recipients.slice(midpoint));
        return;
    }

    throw error;
}

async function materializeCampaignRecipients(
    supabase: ReturnType<typeof getSupabaseAdmin>,
    recipients: CampaignRecipientInsert[]
): Promise<void> {
    for (const batch of chunkArray(recipients, RECIPIENT_MATERIALIZATION_BATCH_SIZE)) {
        await insertRecipientBatch(supabase, batch);
    }
}

async function markAudienceMaterialized(
    supabase: ReturnType<typeof getSupabaseAdmin>,
    campaignId: string,
    materializedAt: string,
    queueDelivery = false
): Promise<void> {
    const update = supabase
        .from('campaigns')
        .update({
            audience_materialized_at: materializedAt,
            updated_at: materializedAt,
            ...(queueDelivery ? { status: 'sending', background_delivery_enabled: true } : {})
        })
        .eq('id', campaignId);
    // A manual Stop can land between the last recipient batch and activation.
    const { error } = process.env.TOKKO_HORIZONTAL_OWNERS === '1'
        ? await databaseRequest(update.eq('status', queueDelivery ? 'draft' : 'scheduled').select('id').single())
        : await databaseRequest(update);
    if (error) throw error;
}

const ENVELOPE_TEMPLATE_MAP: Record<string, string> = {
    msg: 'general_msg_v1',
    notice: 'general_notice_v1',
    alert: 'general_alert_v1',
    btn_join: 'instant_meeting_btn_v1',
    btn_details: 'instant_meeting_btn_v2',
    btn_book: 'instant_meeting_btn_v3',
    friendly_1: 'friendly_msg_v1',
    friendly_2: 'friendly_msg_v2',
    friendly_3: 'friendly_msg_v3',
    friendly_4: 'friendly_msg_v4',
    friendly_5: 'friendly_msg_v5',
    friendly_6: 'friendly_msg_v6',
    casual_1: 'casual_update_v1',
    casual_2: 'casual_update_v3',
    casual_3: 'casual_update_v4',
    simple_1: 'simple_msg_v4'
};

function normalizeStringArray(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return [
        ...new Set(
            value
                .map((item) => (typeof item === 'string' ? item.trim() : ''))
                .filter(Boolean)
        )
    ];
}

function normalizeDateFilter(value: unknown): string {
    return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function normalizeDateFilterMode(value: unknown): DateFilterMode {
    return value === 'exclude' ? 'exclude' : 'include';
}

function getDateToEndString(dateTo: string): string {
    const dateToEnd = new Date(dateTo);
    dateToEnd.setDate(dateToEnd.getDate() + 1);
    return dateToEnd.toISOString().split('T')[0];
}

function normalizePositiveInteger(value: unknown, fallback: number | null = null): number | null {
    const numberValue = typeof value === 'number'
        ? value
        : typeof value === 'string' && value.trim() !== ''
            ? Number(value)
            : NaN;

    if (!Number.isFinite(numberValue)) {
        return fallback;
    }

    const normalized = Math.floor(numberValue);
    return normalized > 0 ? normalized : fallback;
}

function normalizeDeliveryMode(value: unknown): BulkDeliveryMode {
    return value === 'best_time_next_day' ? 'best_time_next_day' : 'now';
}

function normalizeScheduledMessages(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value
        .slice(0, 3)
        .map((message) => (typeof message === 'string' ? message.trim() : ''));
}

function normalizeScheduledMessageTemplates(value: unknown): Array<{ templateName: string | null; templateLanguage: string | null }> {
    if (!Array.isArray(value)) return [];
    return value
        .slice(0, 3)
        .map((item) => {
            if (!item || typeof item !== 'object') {
                return { templateName: null, templateLanguage: null };
            }

            const record = item as Record<string, unknown>;
            return {
                templateName: typeof record.templateName === 'string' && record.templateName.trim()
                    ? record.templateName.trim()
                    : null,
                templateLanguage: typeof record.templateLanguage === 'string' && record.templateLanguage.trim()
                    ? record.templateLanguage.trim()
                    : null
            };
        });
}

function normalizeHour(value: unknown): number | null {
    if (typeof value !== 'number' || !Number.isInteger(value)) return null;
    return value >= 0 && value <= 23 ? value : null;
}

function normalizeBestContactHours(contact: ContactBestTimeRow): number[] {
    const hours: number[] = [];

    if (Array.isArray(contact.best_contact_hours)) {
        for (const item of contact.best_contact_hours) {
            if (!item || typeof item !== 'object') continue;
            const hour = normalizeHour((item as BestContactHour).hour);
            if (hour !== null && !hours.includes(hour)) {
                hours.push(hour);
            }
        }
    }

    const fallbackHour = normalizeHour(contact.best_contact_hour);
    if (fallbackHour !== null && !hours.includes(fallbackHour)) {
        hours.push(fallbackHour);
    }

    return hours.slice(0, 3).sort((a, b) => a - b);
}

function formatPhilippinesScheduledAt(iso: string) {
    return new Intl.DateTimeFormat('en-PH', {
        timeZone: 'Asia/Manila',
        year: 'numeric',
        month: 'short',
        day: '2-digit',
        hour: 'numeric',
        minute: '2-digit',
        hour12: true
    }).format(new Date(iso));
}

async function getBulkScheduleStatus(
    supabase: ReturnType<typeof getSupabaseAdmin>,
    pageId: string,
    campaignIds: string[]
) {
    const uniqueCampaignIds = [...new Set(campaignIds.filter(Boolean))];
    if (uniqueCampaignIds.length === 0) {
        return {
            campaignIds: [],
            total: 0,
            sent: 0,
            failed: 0,
            pending: 0,
            notYetSent: 0,
            allBestTimesSent: false
        };
    }

    const { data: campaigns, error: campaignError } = await supabase
        .from('campaigns')
        .select('id, page_id, total_recipients, sent_count, failed_count')
        .eq('page_id', pageId)
        .in('id', uniqueCampaignIds);

    if (campaignError) {
        throw campaignError;
    }

    const allowedCampaignIds = (campaigns || []).map((campaign) => campaign.id);
    if (allowedCampaignIds.length === 0) {
        return {
            campaignIds: [],
            total: 0,
            sent: 0,
            failed: 0,
            pending: 0,
            notYetSent: 0,
            allBestTimesSent: false
        };
    }

    const { count: pending, error: pendingError } = await supabase
        .from('campaign_recipients')
        .select('contact_id', { count: 'exact', head: true })
        .in('campaign_id', allowedCampaignIds)
        .in('status', ['pending', 'processing']);

    if (pendingError) throw pendingError;

    const total = (campaigns || []).reduce((sum, campaign) => sum + Number(campaign.total_recipients || 0), 0);
    const sent = (campaigns || []).reduce((sum, campaign) => sum + Number(campaign.sent_count || 0), 0);
    const failed = (campaigns || []).reduce((sum, campaign) => sum + Number(campaign.failed_count || 0), 0);
    const pendingCount = pending || 0;

    return {
        campaignIds: allowedCampaignIds,
        total,
        sent,
        failed,
        pending: pendingCount,
        notYetSent: pendingCount + failed,
        allBestTimesSent: total > 0 && sent === total && failed === 0 && pendingCount === 0
    };
}

async function resolveAllMatchingContactIds({
    supabase,
    pageId,
    filters,
    excludedContactIds
}: {
    supabase: ReturnType<typeof getSupabaseAdmin>;
    pageId: string;
    filters: Record<string, unknown>;
    excludedContactIds: string[];
}) {
    const search = typeof filters.search === 'string' ? filters.search.trim() : '';
    const includeTagIds = normalizeStringArray(filters.tagIds);
    const excludeTagIds = normalizeStringArray(filters.excludeTagIds);
    const dateFrom = normalizeDateFilter(filters.dateFrom);
    const dateTo = normalizeDateFilter(filters.dateTo);
    const dateFilterMode = normalizeDateFilterMode(filters.dateFilterMode);

    const columns = ['id', includeTagIds.length && 'included_tag_filter:contact_tags!inner()',
        excludeTagIds.length && 'excluded_tag_filter:contact_tags!left()'].filter(Boolean).join(',');
    let query = supabase
        .from('contacts')
        .select(columns as 'id')
        .eq('page_id', pageId)
        .not('psid', 'is', null)
        .neq('psid', '')
        .order('last_interaction_at', { ascending: false, nullsFirst: false }).order('id');

    if (includeTagIds.length) query = query.in('included_tag_filter.tag_id', includeTagIds);
    if (excludeTagIds.length) query = query.in('excluded_tag_filter.tag_id', excludeTagIds).is('excluded_tag_filter', null);

    if (search) {
        query = query.ilike('name', `%${search}%`);
    }

    if (dateFilterMode === 'exclude') {
        const outsideRangeConditions = [
            ...(dateFrom
                ? [
                    `first_interaction_at.lt.${dateFrom}`,
                    `and(first_interaction_at.is.null,created_at.lt.${dateFrom})`
                ]
                : []),
            ...(dateTo
                ? [
                    `first_interaction_at.gte.${getDateToEndString(dateTo)}`,
                    `and(first_interaction_at.is.null,created_at.gte.${getDateToEndString(dateTo)})`
                ]
                : [])
        ];

        if (outsideRangeConditions.length > 0) {
            query = query.or(outsideRangeConditions.join(','));
        }
    } else {
        if (dateFrom) {
            query = query.or(`first_interaction_at.gte.${dateFrom},and(first_interaction_at.is.null,created_at.gte.${dateFrom})`);
        }

        if (dateTo) {
            query = query.or(`first_interaction_at.lt.${getDateToEndString(dateTo)},and(first_interaction_at.is.null,created_at.lt.${getDateToEndString(dateTo)})`);
        }
    }

    const contactRows = await fetchAllSupabaseRows<{ id: string }>(query);
    const excludedSet = new Set(excludedContactIds);
    return [
        ...new Set(
            contactRows
                .map((row) => row.id)
                .filter((contactId): contactId is string => {
                    if (typeof contactId !== 'string' || contactId.trim() === '') return false;
                    if (excludedSet.has(contactId)) return false;
                    return true;
                })
        )
    ];
}

async function resolveSpecificContactIds({
    supabase,
    pageId,
    contactIds
}: {
    supabase: ReturnType<typeof getSupabaseAdmin>;
    pageId: string;
    contactIds: string[];
}) {
    // assertContactsOnPage already checked the Page and sendable PSID for
    // each selected ID. The owner checks placement again at enqueue.
    if (process.env.TOKKO_HORIZONTAL_OWNERS === '1') return [...new Set(contactIds)];
    const resolved: string[] = [];

    for (const batch of chunkArray(contactIds, SUPABASE_IN_FILTER_BATCH_SIZE)) {
        const { data, error } = await supabase
            .from('contacts')
            .select('id')
            .eq('page_id', pageId)
            .not('psid', 'is', null)
            .neq('psid', '')
            .in('id', batch);

        if (error) {
            throw error;
        }

        resolved.push(
            ...((data || [])
                .map((row) => row.id)
                .filter((contactId): contactId is string => typeof contactId === 'string' && contactId.trim() !== ''))
        );
    }

    return [...new Set(resolved)];
}

export async function POST(
    request: NextRequest,
    { params }: { params: Promise<{ pageId: string }> }
) {
    let savedCampaignId: string | null = null;
    let savedPageId: string | null = null;
    let savedAudienceReady = false;
    try {
        const session = await getSessionFromRequest(request);

        if (!session?.user?.id) {
            return NextResponse.json(
                { error: 'Unauthorized', message: 'Please sign in' },
                { status: 401 }
            );
        }

        const { pageId } = await params;
        savedPageId = pageId;
        const body = await request.json();
        const deliveryMode = normalizeDeliveryMode(body.deliveryMode);
        const messagePart1 = typeof body.messagePart1 === 'string' ? body.messagePart1.trim() : '';
        const messagePart2 = typeof body.messagePart2 === 'string' ? body.messagePart2.trim() : '';
        const messageText = [messagePart1, messagePart2].filter(Boolean).join('\n\n');
        const scheduledMessages = normalizeScheduledMessages(body.scheduledMessages);
        const scheduledMessageTemplates = normalizeScheduledMessageTemplates(body.scheduledMessageTemplates);
        const envelopeWrapper = typeof body.envelopeWrapper === 'string' ? body.envelopeWrapper : 'msg';
        const requestedTemplateName = typeof body.templateName === 'string' && body.templateName.trim()
            ? body.templateName.trim()
            : null;
        const templateLanguage = typeof body.templateLanguage === 'string' && body.templateLanguage.trim()
            ? body.templateLanguage.trim()
            : 'en_US';
        const rawMediaHeader = body.templateMediaHeader;
        const templateMediaHeader =
            rawMediaHeader &&
            rawMediaHeader.type === 'image' &&
            typeof rawMediaHeader.url === 'string' &&
            rawMediaHeader.url.trim()
                ? { type: 'image' as const, url: rawMediaHeader.url.trim() }
                : undefined;

        if (deliveryMode === 'now' && !messageText) {
            return NextResponse.json(
                { error: 'Bad Request', message: 'Message text is required' },
                { status: 400 }
            );
        }

        if (deliveryMode === 'best_time_next_day' && (scheduledMessages.length !== 3 || scheduledMessages.some((message) => !message))) {
            return NextResponse.json(
                { error: 'Bad Request', message: 'Fill up all 3 scheduled messages before using best-time scheduling.' },
                { status: 400 }
            );
        }

        if (deliveryMode === 'best_time_next_day' && templateMediaHeader) {
            return NextResponse.json(
                { error: 'Bad Request', message: 'Media attachments are not available for best-time scheduled bulk messages yet.' },
                { status: 400 }
            );
        }

        const baseTemplateName =
            envelopeWrapper === 'template'
                ? requestedTemplateName
                : envelopeWrapper === 'none'
                    ? null
                    : ENVELOPE_TEMPLATE_MAP[envelopeWrapper] || null;
        // Media template names are page-defined and do not have to follow the
        // app's generated `_media_v1` naming convention. Always preserve the
        // exact approved template selected by the user.
        const templateName = templateMediaHeader ? requestedTemplateName : baseTemplateName;

        if (envelopeWrapper === 'template' && !templateName) {
            return NextResponse.json(
                { error: 'Bad Request', message: 'Pick an approved template before sending.' },
                { status: 400 }
            );
        }

        if (templateMediaHeader && !templateName) {
            return NextResponse.json(
                { error: 'Bad Request', message: 'Media sends require an approved media-header utility template.' },
                { status: 400 }
            );
        }

        if (deliveryMode === 'now' && templateName) {
            const parameterValidationError = getUtilityTemplateParameterValidationError(messageText);
            if (parameterValidationError) {
                return NextResponse.json(
                    { error: 'Invalid utility template message', message: parameterValidationError },
                    { status: 400 }
                );
            }
        }

        const supabase = getSupabaseAdmin();

        const { data: userPage } = await supabase
            .from('user_pages')
            .select('page_id')
            .eq('user_id', session.user.id)
            .eq('page_id', pageId)
            .single();

        if (!userPage) {
            return NextResponse.json(
                { error: 'Forbidden', message: 'You do not have access to this page' },
                { status: 403 }
            );
        }

        if (templateName) {
            const { data: page, error: pageError } = await supabase
                .from('pages')
                .select('fb_page_id, access_token')
                .eq('id', pageId)
                .single();

            if (pageError || !page?.fb_page_id || !page?.access_token) {
                return NextResponse.json(
                    { error: 'Bad Request', message: 'Facebook page credentials are unavailable. Reconnect the page before sending.' },
                    { status: 400 }
                );
            }

            const pageTemplates = await getPageTemplates(page.fb_page_id, page.access_token);
            const approvedTemplate = pageTemplates.find((template) => {
                const status = typeof template?.status === 'string' ? template.status.toUpperCase() : '';
                const language = typeof template?.language === 'string'
                    ? template.language.replace('-', '_')
                    : null;
                const components = Array.isArray(template?.components) ? template.components : [];
                const hasImageHeader = components.some((component: Record<string, unknown>) => (
                    typeof component?.type === 'string' &&
                    component.type.toUpperCase() === 'HEADER' &&
                    typeof component?.format === 'string' &&
                    component.format.toUpperCase() === 'IMAGE'
                ));

                return (
                    template?.name === templateName &&
                    (status === 'APPROVED' || status === 'ACTIVE') &&
                    (!language || language === templateLanguage.replace('-', '_')) &&
                    (templateMediaHeader ? hasImageHeader : !hasImageHeader)
                );
            });

            if (!approvedTemplate) {
                return NextResponse.json(
                    {
                        error: 'Template unavailable',
                        message:
                            `Template '${templateName}' (${templateLanguage}) is not an approved ` +
                            `${templateMediaHeader ? 'image-header ' : ''}template on this Facebook page. Refresh templates and select an approved option.`
                    },
                    { status: 409 }
                );
            }
        }

        const selection = body.selection && typeof body.selection === 'object'
            ? body.selection as Record<string, unknown>
            : {};
        const selectionMode = selection.mode === 'all' ? 'all' : 'specific';
        const selectionFilters = selection.filters && typeof selection.filters === 'object'
            ? selection.filters as Record<string, unknown>
            : {};
        const excludedContactIds = normalizeStringArray(selection.excludedContactIds);
        await assertReadableTagIds(supabase, session.user.id, pageId, [
            ...normalizeStringArray(selectionFilters.tagIds), ...normalizeStringArray(selectionFilters.excludeTagIds)
        ]);
        await assertContactsOnPage(supabase, pageId, [
            ...(selectionMode === 'specific' ? normalizeStringArray(selection.contactIds) : []), ...excludedContactIds
        ]);
        const slice = selection.slice && typeof selection.slice === 'object'
            ? selection.slice as Record<string, unknown>
            : null;
        const batchSize = slice ? normalizePositiveInteger(slice.limit) : null;
        const batchNumber = slice ? normalizePositiveInteger(slice.batchNumber, 1) : null;
        const offset = batchSize && batchNumber ? (batchNumber - 1) * batchSize : 0;
        const intent = {
            page: pageId, message: messageText, template: templateName, language: templateLanguage, media: templateMediaHeader
        };

        if (selectionMode === 'all' && deliveryMode === 'now') {
            const campaignName = typeof body.name === 'string' && body.name.trim()
                ? body.name.trim()
                : `Bulk message ${new Date().toISOString()}`;
            const review = body.reviewUnavailable === true && !slice;
            const releasePreview = await reserveBulkSubmission(supabase, {
                ...intent, selection: {
                    excluded: excludedContactIds, includeTags: normalizeStringArray(selectionFilters.tagIds),
                    excludeTags: normalizeStringArray(selectionFilters.excludeTagIds),
                    search: typeof selectionFilters.search === 'string' ? selectionFilters.search : null,
                    from: normalizeDateFilter(selectionFilters.dateFrom), to: normalizeDateFilter(selectionFilters.dateTo),
                    dateMode: normalizeDateFilterMode(selectionFilters.dateFilterMode), offset, limit: batchSize
                }
            });
            const { data: atomicCampaignRows, error: atomicCampaignError } = await supabase.rpc(
                review ? 'tokko_review_bulk_campaign' : 'create_filtered_tracked_bulk_campaign',
                {
                    ...(review ? { p_confirm_skip: Number.isSafeInteger(body.confirmedUnavailable)
                        ? body.confirmedUnavailable : null } : {}),
                    p_page_id: pageId,
                    p_created_by: session.user.id,
                    p_name: campaignName,
                    p_message_text: serializeCampaignMessageSequence([messageText]),
                    p_template_name: templateName,
                    p_template_language: templateName ? templateLanguage : null,
                    p_search: typeof selectionFilters.search === 'string' ? selectionFilters.search.trim() || null : null,
                    p_include_tag_ids: normalizeStringArray(selectionFilters.tagIds),
                    p_exclude_tag_ids: normalizeStringArray(selectionFilters.excludeTagIds),
                    p_excluded_contact_ids: excludedContactIds,
                    p_date_from: normalizeDateFilter(selectionFilters.dateFrom) || null,
                    p_date_to: normalizeDateFilter(selectionFilters.dateTo) || null,
                    p_date_filter_mode: normalizeDateFilterMode(selectionFilters.dateFilterMode),
                    p_slice_offset: offset,
                    p_slice_limit: batchSize
                }
            );

            if (review && !atomicCampaignError && atomicCampaignRows?.unavailable_count > 0 && !atomicCampaignRows.campaign_id) {
                await releasePreview();
                return NextResponse.json({ code: 'review_unavailable', unavailableCount: atomicCampaignRows.unavailable_count,
                    message: 'The unavailable contact count changed. Review the selection again.' }, { status: 409 });
            }
            if (atomicCampaignError) {
                if (atomicCampaignError.message?.includes('No sendable contacts matched')) {
                    await releasePreview();
                    return NextResponse.json(
                        { error: 'Bad Request', message: atomicCampaignError.message },
                        { status: 400 }
                    );
                }
                throw atomicCampaignError;
            }

            const atomicCampaign = (Array.isArray(atomicCampaignRows)
                ? atomicCampaignRows[0]
                : atomicCampaignRows) as AtomicTrackedCampaignRow | null;
            if (!atomicCampaign?.campaign_id) {
                throw new Error('Database did not return the prepared campaign.');
            }
            savedCampaignId = atomicCampaign.campaign_id;
            savedAudienceReady = true;

            const { error: queueError } = await databaseRequest(supabase
                .from('campaigns')
                .update({
                    ...(templateMediaHeader ? { template_media_header: templateMediaHeader } : {}),
                    status: 'sending', background_delivery_enabled: true,
                    updated_at: new Date().toISOString()
                })
                .eq('id', atomicCampaign.campaign_id)
                .eq('status', 'draft'));
            if (queueError?.code === 'TK409' && templateMediaHeader) {
                // The blocked activation rolled back the header in the same update.
                const { error: saveError } = await databaseRequest(supabase.from('campaigns')
                    .update({ template_media_header: templateMediaHeader })
                    .eq('id', atomicCampaign.campaign_id).eq('status', 'draft'));
                if (saveError) return NextResponse.json({ duplicate: true, campaignId: savedCampaignId,
                    campaignReady: false, message: 'Duplicate send blocked. Review the draft and reselect its media before sending.' }, { status: 409 });
            }
            if (queueError) throw queueError;

            const recipientCount = Number(atomicCampaign.recipient_count || 0);
            const totalMatched = Number(atomicCampaign.total_matched || 0);
            const selectedRange = batchSize && batchNumber
                ? {
                    batchSize,
                    batchNumber,
                    start: totalMatched === 0 ? 0 : offset + 1,
                    end: Math.min(offset + batchSize, totalMatched),
                    totalMatched
                }
                : null;

            return NextResponse.json({
                success: true,
                campaign: {
                    id: atomicCampaign.campaign_id,
                    page_id: pageId,
                    name: campaignName,
                    message_text: serializeCampaignMessageSequence([messageText]),
                    status: 'sending',
                    background_delivery_enabled: true,
                    total_recipients: recipientCount,
                    sent_count: 0,
                    failed_count: 0,
                    template_name: templateName,
                    template_language: templateName ? templateLanguage : null,
                    audience_materialized_at: atomicCampaign.audience_materialized_at
                },
                recipients: recipientCount,
                totalMatched,
                selectedRange,
                send: {
                    success: true,
                    partial: true,
                    queued: true,
                    sent: 0,
                    failed: 0,
                    processed: 0,
                    total: recipientCount,
                    remaining: recipientCount,
                    message: 'Campaign created and ready to send.'
                }
            });
        }

        const resolvedContactIds = selectionMode === 'all'
            ? await resolveAllMatchingContactIds({
                supabase,
                pageId,
                filters: selectionFilters,
                excludedContactIds
            })
            : await resolveSpecificContactIds({
                supabase,
                pageId,
                contactIds: normalizeStringArray(selection.contactIds)
            });
        const totalMatched = resolvedContactIds.length;
        const contactIds = batchSize
            ? resolvedContactIds.slice(offset, offset + batchSize)
            : resolvedContactIds;
        const selectedRange = batchSize
            ? {
                batchSize,
                batchNumber,
                start: totalMatched === 0 ? 0 : offset + 1,
                end: Math.min(offset + batchSize, totalMatched),
                totalMatched
            }
            : null;

        if (contactIds.length === 0) {
            return NextResponse.json(
                {
                    error: 'Bad Request',
                    message: selectedRange
                        ? `No sendable contacts found for batch ${selectedRange.batchNumber}. ${totalMatched} contacts matched the selection.`
                        : 'No sendable contacts matched this selection.'
                },
                { status: 400 }
            );
        }

        if (deliveryMode === 'best_time_next_day') {
            const selected = new Map<string, ContactBestTimeRow>();
            for (const batch of chunkArray(contactIds, SUPABASE_IN_FILTER_BATCH_SIZE)) {
                const { data, error } = await supabase
                    .from('contacts')
                    .select('id, best_contact_hour, best_contact_hours, profile_version')
                    .eq('page_id', pageId)
                    .in('id', batch);

                if (error) {
                    throw error;
                }

                for (const contact of data || []) selected.set(contact.id, contact);
            }

            // Group the authorized versions across URL-sized primary queries.
            const contactsById = new Map<string, ContactBestTimeRow>();
            for (const contact of await readShardDetails([...selected.values()], pageId)) {
                contactsById.set(contact.id, contact);
            }

            const eligibleContacts = contactIds
                .map((contactId) => {
                    const contact = contactsById.get(contactId);
                    if (!contact) return null;
                    const hours = normalizeBestContactHours(contact);
                    if (hours.length < 3) return null;
                    return { id: contactId, hours };
                })
                .filter((contact): contact is { id: string; hours: number[] } => contact !== null);

            if (eligibleContacts.length === 0) {
                return NextResponse.json(
                    {
                        error: 'Bad Request',
                        message: 'No selected contacts have 3 best times to contact yet. Re-sync or recalculate best-time data first.'
                    },
                    { status: 400 }
                );
            }

            const dateParts = getTomorrowPhilippinesDateParts();
            await reserveBulkSubmission(supabase, {
                ...intent, message: '', selection: { contacts: contactIds },
                schedule: [dateParts, scheduledMessages, scheduledMessageTemplates]
            });
            const scheduledCampaigns: ScheduledCampaignSummary[] = [];

            for (let messageIndex = 0; messageIndex < 3; messageIndex++) {
                const scheduledTemplate = scheduledMessageTemplates[messageIndex];
                const scheduledTemplateName = scheduledTemplate?.templateName || templateName;
                const scheduledTemplateLanguage = scheduledTemplate?.templateLanguage || templateLanguage;
                const recipientSchedules = eligibleContacts.map((contact) => ({
                    contactId: contact.id,
                    scheduledAt: getPhilippinesScheduledAtIso(contact.hours[messageIndex], dateParts)
                }));
                const earliestScheduledAt = recipientSchedules
                    .map((recipient) => recipient.scheduledAt)
                    .sort()[0];

                const { data: campaign, error: campaignError } = await supabase
                    .from('campaigns')
                    .insert({
                        page_id: pageId,
                        name: `${typeof body.name === 'string' && body.name.trim() ? body.name.trim() : 'Bulk best-time message'} ${messageIndex + 1}/3`,
                        message_text: serializeCampaignMessageSequence([scheduledMessages[messageIndex]]),
                        status: 'scheduled',
                        scheduled_at: earliestScheduledAt,
                        scheduled_date: earliestScheduledAt,
                        total_recipients: eligibleContacts.length,
                        sent_count: 0,
                        failed_count: 0,
                        created_by: session.user.id,
                        audience_mode: 'specific',
                        use_best_time: true,
                        is_loop: false,
                        loop_status: 'stopped',
                        use_ai_message: false,
                        template_name: scheduledTemplateName,
                        template_language: scheduledTemplateName ? scheduledTemplateLanguage : null,
                        recurrence: 'none'
                    })
                    .select()
                    .single();

                if (campaignError) {
                    throw campaignError;
                }

                await materializeCampaignRecipients(
                    supabase,
                    recipientSchedules.map((recipient) => ({
                            campaign_id: campaign.id,
                            contact_id: recipient.contactId,
                            status: 'pending',
                            scheduled_at: recipient.scheduledAt
                    }))
                );

                await markAudienceMaterialized(supabase, campaign.id, new Date().toISOString());

                scheduledCampaigns.push({
                    id: campaign.id,
                    messageNumber: messageIndex + 1,
                    scheduledAt: earliestScheduledAt,
                    scheduledAtPh: formatPhilippinesScheduledAt(earliestScheduledAt),
                    recipients: eligibleContacts.length,
                    templateName: scheduledTemplateName
                });
            }

            const status = await getBulkScheduleStatus(
                supabase,
                pageId,
                scheduledCampaigns.map((campaign) => campaign.id)
            );

            return NextResponse.json({
                success: true,
                mode: deliveryMode,
                campaigns: scheduledCampaigns,
                recipients: eligibleContacts.length,
                totalMatched,
                skippedContacts: contactIds.length - eligibleContacts.length,
                selectedRange,
                status
            });
        }

        await reserveBulkSubmission(supabase, { ...intent, selection: { contacts: contactIds } });
        const { data: campaign, error: campaignError } = await supabase
            .from('campaigns')
            .insert({
                page_id: pageId,
                name: typeof body.name === 'string' && body.name.trim()
                    ? body.name.trim()
                    : `Bulk message ${new Date().toISOString()}`,
                message_text: serializeCampaignMessageSequence([messageText]),
                status: 'draft',
                total_recipients: contactIds.length,
                sent_count: 0,
                failed_count: 0,
                created_by: session.user.id,
                audience_mode: 'specific',
                use_best_time: false,
                is_loop: false,
                loop_status: 'stopped',
                use_ai_message: false,
                template_name: templateName,
                template_language: templateName ? templateLanguage : null,
                template_media_header: templateMediaHeader,
                recurrence: 'none'
            })
            .select()
            .single();

        if (campaignError) {
            throw campaignError;
        }
        savedCampaignId = campaign.id;

        await materializeCampaignRecipients(
            supabase,
            contactIds.map((contactId) => ({
                    campaign_id: campaign.id,
                    contact_id: contactId,
                    status: 'pending'
            }))
        );

        const audienceMaterializedAt = new Date().toISOString();
        savedAudienceReady = true;
        await markAudienceMaterialized(supabase, campaign.id, audienceMaterializedAt, true);

        return NextResponse.json({
            success: true,
            campaign: {
                ...campaign,
                status: 'sending',
                background_delivery_enabled: true,
                audience_materialized_at: audienceMaterializedAt
            },
            recipients: contactIds.length,
            totalMatched,
            selectedRange,
            // Save automatic continuation before returning, so closing the
            // browser before its first send request cannot strand this queue.
            send: {
                success: true,
                partial: true,
                queued: true,
                sent: 0,
                failed: 0,
                processed: 0,
                total: contactIds.length,
                remaining: contactIds.length,
                message: 'Campaign created and ready to send.'
            }
        });
    } catch (error) {
        if (error instanceof DuplicateSubmission) {
            return NextResponse.json({ duplicate: true, campaignReady: false, message: error.message }, { status: 409 });
        }
        if ((error as { code?: string })?.code === 'TK409') {
            return NextResponse.json({ error: 'Duplicate bulk send', campaignId: savedCampaignId,
                campaignReady: false, duplicate: true,
                message: 'An active campaign already queues this message for overlapping contacts. No new send started. Review the existing campaign and saved draft before retrying.' },
                { status: 409 });
        }
        console.error('Error creating tracked bulk message.');
        return NextResponse.json(
            { error: 'Failed to create tracked bulk message', message: (error as Error).message,
                ...(savedCampaignId ? { campaignId: savedCampaignId, campaignReady: savedAudienceReady,
                    recoveryUrl: getCampaignRecoveryUrl(savedCampaignId, savedPageId) } : {}) },
            { status: error instanceof AccessError ? error.status : 500 }
        );
    }
}

// GET /api/pages/[pageId]/contacts/tracked-bulk-message - Get tracked best-time bulk status
export async function GET(
    request: NextRequest,
    { params }: { params: Promise<{ pageId: string }> }
) {
    try {
        const session = await getSessionFromRequest(request);

        if (!session?.user?.id) {
            return NextResponse.json(
                { error: 'Unauthorized', message: 'Please sign in' },
                { status: 401 }
            );
        }

        const { pageId } = await params;
        const campaignIds = (request.nextUrl.searchParams.get('campaignIds') || '')
            .split(',')
            .map((campaignId) => campaignId.trim())
            .filter(Boolean);

        const supabase = getSupabaseAdmin();

        const { data: userPage } = await supabase
            .from('user_pages')
            .select('page_id')
            .eq('user_id', session.user.id)
            .eq('page_id', pageId)
            .single();

        if (!userPage) {
            return NextResponse.json(
                { error: 'Forbidden', message: 'You do not have access to this page' },
                { status: 403 }
            );
        }

        const status = await getBulkScheduleStatus(supabase, pageId, campaignIds);
        return NextResponse.json({
            success: true,
            status
        });
    } catch (error) {
        console.error('Error fetching tracked bulk message status:', error);
        return NextResponse.json(
            { error: 'Failed to fetch tracked bulk message status', message: (error as Error).message },
            { status: error instanceof AccessError ? error.status : 500 }
        );
    }
}
