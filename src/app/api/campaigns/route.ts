import { NextRequest, NextResponse } from 'next/server';
import { reserveBulkSubmission } from '@/lib/bulk-submission';
import { getSessionFromRequest } from '@/lib/get-session';
import { assertContactsOnPage } from '@/lib/page-access';
import { assertReadableTagIds } from '@/lib/tag-access';
import { AccessError } from '@/lib/account-security';
import { normalizeCampaignMessageParts, serializeCampaignMessageSequence } from '../../../lib/campaign-message-sequence';
import { getNextPhilippinesScheduledAtIso, getPhilippinesDatePartsFromDateString, getPhilippinesScheduledAtIso } from '@/lib/philippines-time';
import { getSupabaseAdmin } from '@/lib/supabase';
import { SUPABASE_IN_FILTER_BATCH_SIZE } from '@/lib/supabase-pagination';
import { PaginatedResponse, Campaign } from '@/types';
import { recordPageActivity } from '@/lib/activity-history';
import { databaseRequest } from '@/lib/database-request';
import { enqueueHorizontalRecipients } from '@/lib/shards/recipient-write';

function normalizeStringArray(value: unknown): string[] {
    if (!Array.isArray(value)) {
        return [];
    }

    return [...new Set(
        value
            .map((item) => (typeof item === 'string' ? item.trim() : ''))
            .filter(Boolean)
    )];
}

function normalizeScheduledAt(value: unknown): string | null {
    if (typeof value !== 'string' || value.trim() === '') {
        return null;
    }

    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) {
        return null;
    }

    return parsed.toISOString();
}

function normalizeTemplateMediaHeader(value: unknown): { type: 'image'; url: string } | null {
    if (!value || typeof value !== 'object') return null;
    const record = value as Record<string, unknown>;
    return record.type === 'image' && typeof record.url === 'string' && record.url.trim()
        ? { type: 'image', url: record.url.trim() }
        : null;
}

// GET /api/campaigns - Get campaigns with pagination
export async function GET(request: NextRequest) {
    try {
        const session = await getSessionFromRequest(request);

        if (!session?.user?.id) {
            return NextResponse.json(
                { error: 'Unauthorized', message: 'Please sign in' },
                { status: 401 }
            );
        }

        const searchParams = request.nextUrl.searchParams;
        const includeCount = searchParams.get('includeCount') !== 'false';
        const campaignId = searchParams.get('campaignId')?.trim() || '';
        const page = campaignId ? 1 : Math.max(1, parseInt(searchParams.get('page') || '1') || 1);
        const pageSize = Math.max(1, Math.min(100, parseInt(searchParams.get('pageSize') || '25') || 25));
        const pageId = searchParams.get('pageId') || '';
        const dateFrom = searchParams.get('dateFrom') || '';
        const dateTo = searchParams.get('dateTo') || '';

        const supabase = getSupabaseAdmin();

        // Get user's accessible pages
        const memberships = supabase
            .from('user_pages')
            .select('page_id')
            .eq('user_id', session.user.id);
        const { data: userPages, error: accessError } = await databaseRequest(
            pageId && !campaignId ? memberships.eq('page_id', pageId) : memberships
        );

        if (accessError) throw accessError;
        const accessiblePageIds = userPages?.map(up => up.page_id) || [];

        if (!campaignId && pageId && !accessiblePageIds.includes(pageId)) {
            return NextResponse.json(
                { error: 'Forbidden', message: 'You do not have access to this page' },
                { status: 403 }
            );
        }

        if (accessiblePageIds.length === 0) {
            return NextResponse.json({
                items: [],
                page,
                pageSize,
                total: includeCount ? 0 : null
            } as PaginatedResponse<Campaign>);
        }

        const fields: string = searchParams.get('view') === 'progress'
            ? 'id,page_id,name,status,updated_at,started_at,scheduled_at,is_loop,loop_status,total_recipients,sent_count,failed_count,failure_counts,last_error,last_error_diagnostic,next_attempt_at,background_delivery_enabled'
            : '*, pages(name)';
        let query = supabase
            .from('campaigns')
            .select(fields, includeCount ? { count: 'exact' } : {})
            .in('page_id', accessiblePageIds)
            .order(searchParams.get('latestBulk') === 'true' ? 'started_at' : 'created_at', { ascending: false, nullsFirst: false })
            .order('created_at', { ascending: false });

        // Direct recovery links search the user's assigned Pages regardless
        // of the current Page, date filters, or historical pagination.
        if (campaignId) {
            query = query.eq('id', campaignId);
        } else if (pageId) {
            query = query.eq('page_id', pageId);
        }

        if (!campaignId && searchParams.get('latestBulk') === 'true') {
            query = query.or('sent_count.gt.0,failed_count.gt.0,started_at.not.is.null,status.in.(sending,completed,cancelled)');
        }

        // Date range filter
        if (!campaignId && dateFrom) {
            query = query.gte('created_at', new Date(dateFrom).toISOString());
        }
        if (!campaignId && dateTo) {
            // Add one day to include the entire end date
            const endDate = new Date(dateTo);
            endDate.setDate(endDate.getDate() + 1);
            query = query.lt('created_at', endDate.toISOString());
        }

        // Apply pagination
        const from = (page - 1) * pageSize;
        const to = from + pageSize - 1;
        query = query.range(from, to);

        const { data: campaigns, error, count } = await databaseRequest(query);

        if (error) throw error;

        return NextResponse.json({
            items: campaigns || [],
            page,
            pageSize,
            total: includeCount ? count || 0 : null
        }, { headers: { 'Cache-Control': 'private, no-store' } });
    } catch (error) {
        console.error('Error fetching campaigns.');
        return NextResponse.json(
            { error: 'Failed to fetch campaigns', message: (error as Error).message },
            { status: error instanceof AccessError ? error.status : 500 }
        );
    }
}

// POST /api/campaigns - Create a campaign
export async function POST(request: NextRequest) {
    try {
        const session = await getSessionFromRequest(request);

        if (!session?.user?.id) {
            return NextResponse.json(
                { error: 'Unauthorized', message: 'Please sign in' },
                { status: 401 }
            );
        }

        const body = await request.json();
        const {
            pageId,
            name,
            messageText,
            contactIds,
            useBestTime,
            scheduledDate,
            isLoop,
            aiPrompt,
            useAiMessage,
            scheduledAt: rawScheduledAt,
            audienceMode: rawAudienceMode,
            audienceRules: rawAudienceRules,
            templateName: rawTemplateName,
            templateLanguage: rawTemplateLanguage,
            messageParts: rawMessageParts,
            recurrence: rawRecurrence,
            recurrenceEndAt: rawRecurrenceEndAt,
            templateMediaHeader: rawTemplateMediaHeader,
            templateMediaHeaders: rawTemplateMediaHeaders,
            selectAll: rawSelectAll,
            selectedTagId: rawSelectedTagId
        } = body;
        const templateMediaHeader = normalizeTemplateMediaHeader(rawTemplateMediaHeader);
        const templateMediaHeaders = Array.isArray(rawTemplateMediaHeaders)
            ? rawTemplateMediaHeaders.map(normalizeTemplateMediaHeader)
            : null;
        const templateName = typeof rawTemplateName === 'string' && rawTemplateName.trim() ? rawTemplateName.trim() : null;
        const templateLanguage = typeof rawTemplateLanguage === 'string' && rawTemplateLanguage.trim() ? rawTemplateLanguage.trim() : null;
        const scheduledAt = normalizeScheduledAt(rawScheduledAt);
        const recurrence = rawRecurrence === 'daily' ? 'daily' : 'none';
        const recurrenceEndAt = recurrence === 'daily' ? normalizeScheduledAt(rawRecurrenceEndAt) : null;
        const messageParts = normalizeCampaignMessageParts(rawMessageParts);
        const campaignMessageText = Array.isArray(rawMessageParts) && messageParts.length > 0
            ? serializeCampaignMessageSequence(rawMessageParts)
            : typeof messageText === 'string'
                ? messageText
                : '';
        const audienceMode = rawAudienceMode === 'dynamic' ? 'dynamic' : 'specific';
        const audienceStartDate =
            typeof rawAudienceRules?.startDate === 'string' && rawAudienceRules.startDate.trim() !== ''
                ? rawAudienceRules.startDate.trim()
                : null;
        const audienceIncludeTagIds = normalizeStringArray(rawAudienceRules?.includeTagIds);
        const audienceExcludeTagIds = normalizeStringArray(rawAudienceRules?.excludeTagIds);

        // For loop campaigns, messageText is optional (AI generates it), but aiPrompt is required
        if (!pageId || !name) {
            return NextResponse.json(
                { error: 'Bad Request', message: 'pageId and name are required' },
                { status: 400 }
            );
        }

        // Validate loop campaign requirements
        if (isLoop && !aiPrompt) {
            return NextResponse.json(
                { error: 'Bad Request', message: 'aiPrompt is required for loop campaigns' },
                { status: 400 }
            );
        }

        // For regular campaigns with AI personalization, need aiPrompt
        if (!isLoop && useAiMessage && !aiPrompt) {
            return NextResponse.json(
                { error: 'Bad Request', message: 'aiPrompt is required for AI personalized campaigns' },
                { status: 400 }
            );
        }

        // For non-loop, non-AI campaigns, messageText is required
        if (!isLoop && !useAiMessage && !campaignMessageText) {
            return NextResponse.json(
                { error: 'Bad Request', message: 'messageText is required for regular campaigns' },
                { status: 400 }
            );
        }

        if (rawScheduledAt && !scheduledAt) {
            return NextResponse.json(
                { error: 'Bad Request', message: 'scheduledAt must be a valid ISO date-time string' },
                { status: 400 }
            );
        }

        if (!isLoop && audienceMode === 'dynamic' && !scheduledAt) {
            return NextResponse.json(
                { error: 'Bad Request', message: 'scheduledAt is required for dynamic scheduled audiences' },
                { status: 400 }
            );
        }

        // Validate scheduling params
        if (useBestTime && !scheduledDate && !isLoop) {
            return NextResponse.json(
                { error: 'Bad Request', message: 'scheduledDate is required when useBestTime is enabled' },
                { status: 400 }
            );
        }

        const supabase = getSupabaseAdmin();

        // Verify user has access to page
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

        // Determine campaign status
        // Loop campaigns start as 'scheduled' with loop_status 'active'
        // Best time campaigns are 'scheduled', regular campaigns are 'draft'
        const campaignStatus = isLoop || useBestTime || scheduledAt ? 'scheduled' : 'draft';
        const shouldMaterializeRecipientsNow = audienceMode !== 'dynamic' || !scheduledAt;
        const normalizedContactIds = normalizeStringArray(contactIds);
        await assertReadableTagIds(supabase, session.user.id, pageId, [
            ...audienceIncludeTagIds, ...audienceExcludeTagIds,
            ...(typeof rawSelectedTagId === 'string' && rawSelectedTagId.trim() ? [rawSelectedTagId.trim()] : [])
        ]);
        await assertContactsOnPage(supabase, pageId, normalizedContactIds);
        const intent = {
            page: pageId, message: campaignMessageText, template: templateName, language: templateLanguage,
            media: templateMediaHeader, headers: templateMediaHeaders
        };

        if (
            rawSelectAll === true &&
            campaignStatus === 'draft' &&
            audienceMode === 'specific' &&
            !isLoop &&
            !useAiMessage
        ) {
            const excludedContactIds = normalizeStringArray(body.excludedContactIds);
            await assertContactsOnPage(supabase, pageId, excludedContactIds);
            const selectedTagId = typeof rawSelectedTagId === 'string' && rawSelectedTagId.trim()
                ? rawSelectedTagId.trim()
                : null;
            const review = body.reviewUnavailable === true;
            const releasePreview = await reserveBulkSubmission(supabase, {
                ...intent, selection: { excluded: excludedContactIds, includeTags: selectedTagId ? [selectedTagId] : [] }
            });
            const { data: rows, error: atomicError } = await supabase.rpc(
                review ? 'tokko_review_bulk_campaign' : 'create_filtered_tracked_bulk_campaign',
                {
                    ...(review ? { p_confirm_skip: Number.isSafeInteger(body.confirmedUnavailable)
                        ? body.confirmedUnavailable : null } : {}),
                    p_page_id: pageId,
                    p_created_by: session.user.id,
                    p_name: name,
                    p_message_text: campaignMessageText,
                    p_template_name: templateName,
                    p_template_language: templateName ? (templateLanguage || 'en_US') : null,
                    p_search: null,
                    p_include_tag_ids: selectedTagId ? [selectedTagId] : [],
                    p_exclude_tag_ids: [],
                    p_excluded_contact_ids: excludedContactIds,
                    p_date_from: null,
                    p_date_to: null,
                    p_date_filter_mode: 'include',
                    p_slice_offset: 0,
                    p_slice_limit: null
                }
            );

            if (review && !atomicError && rows?.unavailable_count > 0 && !rows.campaign_id) {
                await releasePreview();
                return NextResponse.json({ code: 'review_unavailable', unavailableCount: rows.unavailable_count,
                    message: 'The unavailable contact count changed. Review the selection again.' }, { status: 409 });
            }
            if (review && atomicError?.code === '22023') {
                await releasePreview();
                return NextResponse.json({ message: atomicError.message }, { status: 400 });
            }
            if (atomicError) throw atomicError;
            const prepared = Array.isArray(rows) ? rows[0] : rows;
            if (!prepared?.campaign_id) {
                throw new Error('Database did not return the prepared select-all campaign.');
            }

            if (templateMediaHeader || templateMediaHeaders?.some(Boolean)) {
                const { error: mediaError } = await supabase
                    .from('campaigns')
                    .update({
                        template_media_header: templateMediaHeader,
                        template_media_headers: templateMediaHeaders?.some(Boolean) ? templateMediaHeaders : null
                    })
                    .eq('id', prepared.campaign_id);
                if (mediaError) throw mediaError;
            }

            return NextResponse.json({
                campaign: {
                    id: prepared.campaign_id,
                    page_id: pageId,
                    name,
                    message_text: campaignMessageText,
                    status: 'draft',
                    total_recipients: Number(prepared.recipient_count || 0),
                    sent_count: 0,
                    failed_count: 0,
                    template_name: templateName,
                    template_language: templateName ? (templateLanguage || 'en_US') : null,
                    audience_materialized_at: prepared.audience_materialized_at
                }
            });
        }

        await reserveBulkSubmission(supabase, {
            ...intent,
            selection: audienceMode === 'dynamic' ? {
                from: audienceStartDate, includeTags: audienceIncludeTagIds, excludeTags: audienceExcludeTagIds
            } : { contacts: normalizedContactIds },
            schedule: campaignStatus === 'draft' && !useAiMessage ? null : [
                scheduledAt, scheduledDate, !!useBestTime, recurrence, recurrenceEndAt,
                !!isLoop, !!useAiMessage, aiPrompt || null
            ]
        });
        // Create campaign
        const { data: campaign, error: campaignError } = await supabase
            .from('campaigns')
            .insert({
                page_id: pageId,
                name,
                message_text: (isLoop || useAiMessage) ? null : campaignMessageText, // AI campaigns don't use pre-written message
                status: campaignStatus,
                scheduled_at: scheduledAt,
                total_recipients: shouldMaterializeRecipientsNow ? normalizedContactIds.length : 0,
                sent_count: 0,
                created_by: session.user.id,
                use_best_time: useBestTime || isLoop || false, // Loop always uses best time
                scheduled_date: scheduledDate || null,
                audience_mode: audienceMode,
                audience_start_date: audienceStartDate,
                audience_include_tag_ids: audienceIncludeTagIds,
                audience_exclude_tag_ids: audienceExcludeTagIds,
                // Loop campaign fields
                is_loop: isLoop || false,
                ai_prompt: (isLoop || useAiMessage) ? aiPrompt : null, // Store aiPrompt for AI campaigns
                loop_status: isLoop ? 'active' : 'stopped',
                use_ai_message: useAiMessage || false,
                template_name: (!isLoop && !useAiMessage) ? templateName : null,
                template_language: (!isLoop && !useAiMessage && templateName) ? (templateLanguage || 'en_US') : null,
                template_media_header: (!isLoop && !useAiMessage) ? templateMediaHeader : null,
                template_media_headers: (!isLoop && !useAiMessage && templateMediaHeaders?.some(Boolean))
                    ? templateMediaHeaders
                    : null,
                recurrence: !isLoop && scheduledAt ? recurrence : 'none',
                recurrence_end_at: !isLoop && scheduledAt && recurrence === 'daily' ? recurrenceEndAt : null
            })
            .select()
            .single();

        if (campaignError) throw campaignError;

        // Add recipients if provided - batch inserts to avoid Supabase payload limits
        if (shouldMaterializeRecipientsNow && normalizedContactIds.length > 0) {
            const BATCH_SIZE = process.env.TOKKO_HORIZONTAL_OWNERS === '1' ? 5000 : 500;

            // If using best time, we need to fetch contacts' best_contact_hour
            let contactBestTimes: Map<string, number | null> = new Map();
            if (useBestTime) {
                // Fetch best_contact_hour for all contacts
                for (let i = 0; i < normalizedContactIds.length; i += SUPABASE_IN_FILTER_BATCH_SIZE) {
                    const batchIds = normalizedContactIds.slice(i, i + SUPABASE_IN_FILTER_BATCH_SIZE);
                    const { data: contacts, error: contactsError } = await supabase
                        .from('contacts')
                        .select('id, best_contact_hour')
                        .eq('page_id', pageId)
                        .in('id', batchIds);

                    if (contactsError) {
                        throw new Error(`Failed to load contact best times: ${contactsError.message}`);
                    }

                    if (contacts) {
                        for (const contact of contacts) {
                            contactBestTimes.set(contact.id, contact.best_contact_hour);
                        }
                    }
                }
            }

            for (let i = 0; i < normalizedContactIds.length; i += BATCH_SIZE) {
                const batchIds = normalizedContactIds.slice(i, i + BATCH_SIZE);
                const recipients = batchIds.map((contactId: string) => {
                    let scheduledAt: string | null = null;

                    // For loop campaigns or useBestTime, calculate scheduled_at
                    if (isLoop || (useBestTime && scheduledDate)) {
                        const bestHour = contactBestTimes.get(contactId);
                        const hour = bestHour !== null && bestHour !== undefined ? bestHour : 12; // Default to noon

                        if (isLoop) {
                            // For loops, schedule for the next occurrence of the PH best-time hour.
                            scheduledAt = getNextPhilippinesScheduledAtIso(hour);
                        } else {
                            // Regular best time scheduling uses the selected PH calendar date.
                            const dateParts = getPhilippinesDatePartsFromDateString(scheduledDate);
                            scheduledAt = dateParts
                                ? getPhilippinesScheduledAtIso(hour, dateParts)
                                : null;
                        }
                    }

                    return {
                        campaign_id: campaign.id,
                        contact_id: contactId,
                        status: 'pending',
                        scheduled_at: scheduledAt
                    };
                });

                if (process.env.TOKKO_HORIZONTAL_OWNERS === '1') {
                    await enqueueHorizontalRecipients(supabase, recipients);
                    continue;
                }
                const { error: insertError } = await supabase
                    .from('campaign_recipients')
                    .insert(recipients);

                if (insertError) throw insertError;
            }

        }

        return NextResponse.json({ campaign });
    } catch (error) {
        if (error instanceof AccessError) return NextResponse.json({ message: error.message }, { status: error.status });
        console.error('Error creating campaign.');
        return NextResponse.json(
            { error: 'Failed to create campaign', message: (error as Error).message },
            { status: 500 }
        );
    }
}

// PUT /api/campaigns - Update a campaign
export async function PUT(request: NextRequest) {
    try {
        const session = await getSessionFromRequest(request);

        if (!session?.user?.id) {
            return NextResponse.json(
                { error: 'Unauthorized', message: 'Please sign in' },
                { status: 401 }
            );
        }

        const body = await request.json();
        const { id, name, messageText, status } = body;

        if (!id) {
            return NextResponse.json(
                { error: 'Bad Request', message: 'Campaign ID is required' },
                { status: 400 }
            );
        }

        const supabase = getSupabaseAdmin();

        // Get campaign and verify access
        const { data: campaign } = await supabase
            .from('campaigns')
            .select('page_id')
            .eq('id', id)
            .single();

        if (!campaign) {
            return NextResponse.json(
                { error: 'Not Found', message: 'Campaign not found' },
                { status: 404 }
            );
        }

        const { data: userPage } = await supabase
            .from('user_pages')
            .select('page_id')
            .eq('user_id', session.user.id)
            .eq('page_id', campaign.page_id)
            .single();

        if (!userPage) {
            return NextResponse.json(
                { error: 'Forbidden', message: 'You do not have access to this campaign' },
                { status: 403 }
            );
        }

        const updates: { name?: string; message_text?: string; status?: string; updated_at: string } = {
            updated_at: new Date().toISOString()
        };
        if (name) updates.name = name;
        if (messageText) updates.message_text = messageText;
        if (status) updates.status = status;

        const { data: updatedCampaign, error } = await supabase
            .from('campaigns')
            .update(updates)
            .eq('id', id)
            .select()
            .single();

        if (error) throw error;

        return NextResponse.json({ campaign: updatedCampaign });
    } catch (error) {
        console.error('Error updating campaign.');
        return NextResponse.json(
            { error: 'Failed to update campaign', message: (error as Error).message },
            { status: error instanceof AccessError ? error.status : 500 }
        );
    }
}

// DELETE /api/campaigns - Delete a campaign
export async function DELETE(request: NextRequest) {
    try {
        const session = await getSessionFromRequest(request);

        if (!session?.user?.id) {
            return NextResponse.json(
                { error: 'Unauthorized', message: 'Please sign in' },
                { status: 401 }
            );
        }

        const searchParams = request.nextUrl.searchParams;
        const id = searchParams.get('id');

        if (!id) {
            return NextResponse.json(
                { error: 'Bad Request', message: 'Campaign ID is required' },
                { status: 400 }
            );
        }

        const supabase = getSupabaseAdmin();

        // Get campaign and verify access
        const { data: campaign } = await supabase
            .from('campaigns')
            .select('*')
            .eq('id', id)
            .single();

        if (!campaign) {
            return NextResponse.json(
                { error: 'Not Found', message: 'Campaign not found' },
                { status: 404 }
            );
        }

        const { data: userPage } = await supabase
            .from('user_pages')
            .select('page_id')
            .eq('user_id', session.user.id)
            .eq('page_id', campaign.page_id)
            .single();

        if (!userPage) {
            return NextResponse.json(
                { error: 'Forbidden', message: 'You do not have access to this campaign' },
                { status: 403 }
            );
        }

        // In owner mode the campaign trigger checks both queues before it
        // removes terminal history. A separate delete can lose a manual Stop.
        const horizontal = process.env.TOKKO_HORIZONTAL_OWNERS === '1';
        if (!horizontal) {
            await supabase
                .from('campaign_recipients')
                .delete()
                .eq('campaign_id', id);
        }

        // Delete campaign
        const { error } = await supabase
            .from('campaigns')
            .delete()
            .eq('id', id);

        if (horizontal && error?.code === '23503') {
            throw new AccessError(409, 'This campaign has active work or queued recipients. Its queue is unchanged.');
        }
        if (horizontal && error) throw new AccessError(503, 'Could not confirm campaign deletion. Refresh before retrying.');
        if (error) throw error;

        await recordPageActivity(supabase, {
            pageId: campaign.page_id,
            actorUserId: session.user.id,
            actionType: 'bulk_campaign_deleted',
            entityType: 'campaign',
            entityId: campaign.id,
            summary: `Deleted campaign: ${campaign.name || campaign.id}`,
            targetCount: Number(campaign.total_recipients || 0),
            successCount: Number(campaign.sent_count || 0),
            failureCount: Number(campaign.failed_count || 0),
            details: {
                campaignName: campaign.name,
                campaignStatus: campaign.status,
                messageText: campaign.message_text,
                templateName: campaign.template_name,
                scheduledAt: campaign.scheduled_at,
                originallyCreatedBy: campaign.created_by,
                originallyCreatedAt: campaign.created_at
            }
        });

        return NextResponse.json({ success: true });
    } catch (error) {
        console.error('Error deleting campaign.');
        return NextResponse.json(
            { error: 'Failed to delete campaign', message: (error as Error).message },
            { status: error instanceof AccessError ? error.status : 500 }
        );
    }
}
