import { traceFunction } from '@/lib/operation-telemetry';
import { decodeContactCursor, encodeContactCursor } from '@/lib/contact-selection-cursor';
import { NextRequest, NextResponse } from 'next/server';
import { canReadPageTag, assertReadableTagIds } from '@/lib/tag-access';
import { AccessError } from '@/lib/account-security';
import { getSupabaseAdmin } from '@/lib/supabase';
import { readShardDetails } from '@/lib/shards/read';
import { indexedContacts } from '@/lib/shards/contacts';
import { PaginatedResponse, Contact } from '@/types';
import { normalizeContactName } from '../../../../../lib/contact-names';
import { chunkArray } from '@/lib/chunking';
import { fetchAllSupabaseRows, SUPABASE_IN_FILTER_BATCH_SIZE } from '@/lib/supabase-pagination';
import { databaseRequest, databaseErrorDetails } from '@/lib/database-request';
import { getSessionFromRequest } from '@/lib/get-session';

type DateFilterMode = 'include' | 'exclude';
type HumanAgentSort = 'expiring' | 'latest' | 'name_asc' | 'name_desc';

function getHumanAgentSort(value: string | null): HumanAgentSort {
    return value === 'latest' || value === 'name_asc' || value === 'name_desc'
        ? value
        : 'expiring';
}

function getDateToEndString(dateTo: string): string {
    const dateToEnd = new Date(dateTo);
    dateToEnd.setDate(dateToEnd.getDate() + 1);
    return dateToEnd.toISOString().split('T')[0];
}

// GET /api/pages/[pageId]/contacts - Get contacts with pagination
async function GETImplementation(
    request: NextRequest,
    { params }: { params: Promise<{ pageId: string }> }
) {
    const requestId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const logPrefix = `[CONTACTS_GET][${requestId}]`;
    const logInfo = (message: string, data?: unknown) => {
        if (data !== undefined) {
            console.log(`${logPrefix} ${message}`, data);
            return;
        }
        console.log(`${logPrefix} ${message}`);
    };
    const logWarn = (message: string, data?: unknown) => {
        if (data !== undefined) {
            console.warn(`${logPrefix} ${message}`, data);
            return;
        }
        console.warn(`${logPrefix} ${message}`);
    };
    const logError = (message: string, data?: unknown) => {
        if (data !== undefined) {
            console.error(`${logPrefix} ${message}`, data);
            return;
        }
        console.error(`${logPrefix} ${message}`);
    };

    try {
        const session = await getSessionFromRequest(request);

        if (!session?.user?.id) {
            logWarn('Unauthorized contacts request');
            return NextResponse.json(
                { error: 'Unauthorized', message: 'Please sign in' },
                { status: 401 }
            );
        }

        const { pageId } = await params;
        const searchParams = request.nextUrl.searchParams;
        const page = parseInt(searchParams.get('page') || '1');
        const pageSize = parseInt(searchParams.get('pageSize') || '25');
        const search = searchParams.get('search') || '';
        // Support both multi-tag (comma-separated) and legacy single-tag params
        const tagIdsRaw = searchParams.get('tagIds') || searchParams.get('tagId') || '';
        const excludeTagIdsRaw = searchParams.get('excludeTagIds') || searchParams.get('excludeTagId') || '';
        const tagIds = tagIdsRaw ? tagIdsRaw.split(',').filter(Boolean) : [];
        const excludeTagIds = excludeTagIdsRaw ? excludeTagIdsRaw.split(',').filter(Boolean) : [];
        const sendableOnly = searchParams.get('sendable') === 'true'; // Only return contacts with valid PSIDs
        const humanAgentWindowOnly = searchParams.get('humanAgentWindow') === 'true';
        const humanAgentSort = getHumanAgentSort(searchParams.get('sort'));
        const idsOnly = searchParams.get('view') === 'ids';
        const afterId = searchParams.get('afterId');
        if (afterId !== null && (!idsOnly || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(afterId))) {
            return NextResponse.json({ message: 'Invalid contact ID cursor.' }, { status: 400 });
        }
        const selection = searchParams.get('view') === 'bulk-selection' && humanAgentWindowOnly;
        const chronological = selection && (humanAgentSort === 'expiring' || humanAgentSort === 'latest');
        const token = searchParams.get('cursor');
        const cursor = chronological && token ? decodeContactCursor(token, pageId, humanAgentSort) : null;
        if (token !== null && !cursor) {
            return NextResponse.json({ message: 'Invalid contact selection cursor.' }, { status: 400 });
        }
        const includeCount = !idsOnly && !selection && searchParams.get('includeCount') !== 'false';
        const includeTags = !idsOnly && !selection && searchParams.get('includeTags') !== 'false';
        const dateFrom = searchParams.get('dateFrom') || '';
        const dateTo = searchParams.get('dateTo') || '';
        const dateFilterMode: DateFilterMode = searchParams.get('dateFilterMode') === 'exclude'
            ? 'exclude'
            : 'include';

        logInfo('Contacts request received', {
            userId: session.user.id,
            pageId,
            page,
            pageSize,
            hasSearch: Boolean(search),
            searchLength: search.length,
            includeTagCount: tagIds.length,
            excludeTagCount: excludeTagIds.length,
            sendableOnly,
            includeCount,
            dateFrom: dateFrom || null,
            dateTo: dateTo || null,
            dateFilterMode
        });

        const supabase = getSupabaseAdmin();

        // Verify user has access to page. The tag-authorization read has no
        // dependency on the membership row, so both guards run concurrently.
        const [userPageResult] = await Promise.all([
            databaseRequest(supabase
                .from('user_pages')
                .select('page_id')
                .eq('user_id', session.user.id)
                .eq('page_id', pageId)
                .single()),
            databaseRequest(assertReadableTagIds(supabase, session.user.id, pageId, [...tagIds, ...excludeTagIds]))
        ]);
        const { data: userPage, error: accessError } = userPageResult;

        if (accessError && accessError.code !== 'PGRST116') {
            logError('Page assignment lookup failed', databaseErrorDetails(accessError));
            throw new AccessError(503, 'Page access could not be checked. Please retry.');
        }

        if (!userPage) {
            logWarn('User attempted contacts request for page without access', {
                userId: session.user.id,
                pageId
            });
            return NextResponse.json(
                { error: 'Forbidden', message: 'You do not have access to this page' },
                { status: 403 }
            );
        }

        // Build query — fetch contacts WITHOUT the tag join. The tag join was
        // causing failures on large pages (e.g., "Zeus Media") because the
        // joined response could exceed Supabase row/size limits. Tags are
        // fetched separately below for the page of contacts being returned.
        const tagFilterSelect = [
            tagIds.length > 0 ? 'included_tag_filter:contact_tags!inner()' : '',
            excludeTagIds.length > 0 ? 'excluded_tag_filter:contact_tags!left()' : ''
        ].filter(Boolean).join(',');
        const columns = idsOnly ? 'id' : selection ? 'id,name,last_inbound_at,updated_at' : '*';
        const contactSelect = [columns, tagFilterSelect].filter(Boolean).join(',') as '*';
        const contactsTable = supabase.from('contacts');
        const plainPage = !idsOnly && !selection && !humanAgentWindowOnly &&
            !tagIds.length && !excludeTagIds.length && !dateFrom && !dateTo && !cursor && !afterId;
        const horizontal = process.env.TOKKO_HORIZONTAL_OWNERS === '1';
        const windowed = horizontal && !idsOnly && !humanAgentWindowOnly;
        let query = includeCount && !windowed
            ? contactsTable.select(contactSelect, { count: 'exact' })
            : contactsTable.select(contactSelect);
        query = query.eq('page_id', pageId);

        if (humanAgentWindowOnly && !idsOnly) {
            if (humanAgentSort === 'name_asc' || humanAgentSort === 'name_desc') {
                query = query
                    .order('name', { ascending: humanAgentSort === 'name_asc', nullsFirst: false })
                    .order('last_inbound_at', { ascending: false, nullsFirst: false });
            } else {
                query = query.order('last_inbound_at', {
                    ascending: humanAgentSort === 'expiring',
                    nullsFirst: false
                });
            }
        } else if (!idsOnly) {
            query = query.order('last_interaction_at', { ascending: false, nullsFirst: false });
        }

        if (humanAgentWindowOnly) {
            const now = new Date();
            query = query
                .gte('last_inbound_at', new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000 + 60 * 1000).toISOString())
                .lte('last_inbound_at', now.toISOString())
                .not('psid', 'is', null)
                .neq('psid', '');
        }

        // Filter for sendable contacts only (those with valid PSIDs)
        if (sendableOnly) {
            query = query.not('psid', 'is', null).neq('psid', '');
        }

        // Apply search filter
        if (search) {
            query = query.ilike('name', `%${search}%`);
        }

        // Apply date range filter on first_interaction_at (falls back to created_at)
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

        // Apply include tag filter (OR logic — contacts with ANY of the selected tags)
        if (tagIds.length > 0) {
            query = query.in('included_tag_filter.tag_id', tagIds);
        }

        // Apply exclude tag filter (OR logic — exclude contacts with ANY of the excluded tags)
        if (excludeTagIds.length > 0) {
            query = query
                .in('excluded_tag_filter.tag_id', excludeTagIds)
                .is('excluded_tag_filter', null);
        }

        // Apply pagination
        if (afterId) query = query.gt('id', afterId);
        if (cursor) {
            const ascending = humanAgentSort === 'expiring';
            query = ascending ? query.gte('last_inbound_at', cursor.inbound) : query.lte('last_inbound_at', cursor.inbound);
            query = query.or(`last_inbound_at.${ascending ? 'gt' : 'lt'}.${cursor.inbound},and(last_inbound_at.eq.${cursor.inbound},id.gt.${cursor.id})`);
        }
        const from = afterId || cursor ? 0 : (page - 1) * pageSize;
        const to = from + pageSize - 1;
        query = query.order('id', { ascending: true }).range(from, to);

        const indexed = plainPage && !sendableOnly && !horizontal
            ? await indexedContacts(supabase, pageId, search, from, pageSize) : null;
        // One snapshot for both owner prefixes, exact count and tag links.
        // Page and tag access must be established before calling this RPC.
        const window = windowed ? await databaseRequest(supabase.rpc('tokko_contact_window', {
            p_page: pageId, p_offset: from, p_limit: pageSize, p_count: includeCount,
            p_tags: includeTags, p_search: search, p_include: tagIds, p_exclude: excludeTagIds,
            p_from: dateFrom || null, p_to: dateTo || null, p_mode: dateFilterMode
        }), 27_000) : null;
        const batch = window?.data as {
            items: Contact[]; total: number | null;
            links: { contact_id: string; tag_id: string; created_by: string | null }[];
        } | undefined;
        if (windowed && (window?.error || !batch || !Array.isArray(batch.items) || !Array.isArray(batch.links)
            || batch.items.length > pageSize || batch.items.some(c => !c?.id || c.page_id !== pageId)
            || new Set(batch.items.map(c => c.id)).size !== batch.items.length
            || (includeCount && (batch.total === null || !Number.isSafeInteger(batch.total) || batch.total < 0
                || batch.items.length !== Math.min(pageSize, Math.max(0, batch.total - from)))))) {
            if (window?.error) logError('Contact window failed', databaseErrorDetails(window.error));
            throw new AccessError(503, 'Contact list is temporarily unavailable. Please retry.');
        }
        const result = batch ? { data: batch.items, count: batch.total, error: null } : indexed ?? await databaseRequest(query);
        const { data: rawContacts, error } = result;

        if (error) {
            logError('Supabase error fetching contacts', databaseErrorDetails(error));
            throw error;
        }
        const count = result.count;

        if (idsOnly) {
            return NextResponse.json({ items: (rawContacts || []).map(({ id }) => ({ id })), page, pageSize, total: null },
                { headers: { 'Cache-Control': 'private, no-store' } });
        }

        // Fetch tag relations only for the contacts on this page of results.
        const pageContactIds = (rawContacts || []).map((c) => c.id).filter((id): id is string => typeof id === 'string');
        const tagsByContact = new Map<string, { tag_id: string; created_by: string | null; tags: Record<string, unknown> }[]>();

        if (includeTags && pageContactIds.length > 0) {
            // A contact can have several tags. Read every relation page rather
            // than losing tags after PostgREST's row limit or oversized URL.
            const relations: { contact_id: string; tag_id: string; created_by: string | null; tags?: unknown }[] = [];
            if (batch) {
                const eligible = new Set(pageContactIds);
                for (const row of batch.links) {
                    if (!eligible.has(row.contact_id) || !row.tag_id) throw new AccessError(503, 'Invalid contact tags.');
                    relations.push(row);
                }
            }
            for (const batch of chunkArray(windowed ? [] : pageContactIds, SUPABASE_IN_FILTER_BATCH_SIZE)) {
                const contactTags = supabase.from('contact_tags');
                const links = horizontal ? contactTags.select('contact_id, tag_id, created_by')
                    : contactTags.select('contact_id, tag_id, created_by, tags(*,tag_shares(shared_with_user_id))');
                const tagRows = await databaseRequest(fetchAllSupabaseRows(links
                    .in('contact_id', batch).order('contact_id').order('tag_id')));
                for (const row of tagRows) relations.push(row);
            }
            // Embedding shared tags on the owner view triggers a remote contact lookup per relation.
            const tagsById = new Map<string, Record<string, unknown>>();
            if (horizontal) {
                const ids = [...new Set(relations.map(row => row.tag_id))];
                for (const batch of chunkArray(ids, SUPABASE_IN_FILTER_BATCH_SIZE)) {
                    const { data, error } = await databaseRequest(supabase.from('tags')
                        .select('*,tag_shares(shared_with_user_id)').in('id', batch));
                    if (error) throw error;
                    for (const tag of data || []) tagsById.set(tag.id, tag);
                }
            }
            for (const row of relations) {
                const tagsField = horizontal ? tagsById.get(row.tag_id) : row.tags;
                const tagsObj = tagsField && typeof tagsField === 'object' && !Array.isArray(tagsField)
                    ? (tagsField as Record<string, unknown>)
                    : Array.isArray(tagsField) ? (tagsField[0] as Record<string, unknown>) || {} : {};
                if (!canReadPageTag(tagsObj, session.user.id, pageId)) continue;
                const { tag_shares: _shares, ...safeTag } = tagsObj;
                const list = tagsByContact.get(row.contact_id) || [];
                list.push({ tag_id: row.tag_id, created_by: row.created_by ?? null, tags: safeTag });
                tagsByContact.set(row.contact_id, list);
            }
        }

        const detailed = selection ? rawContacts : await readShardDetails(rawContacts || [], pageId);
        const contacts = (detailed || []).map((c) => ({
            ...c,
            contact_tags: tagsByContact.get(c.id) || []
        }));

        const taggedByIds = [
            ...new Set(
                (contacts || [])
                    .flatMap((contact) =>
                        (contact.contact_tags || [])
                            .map((ct: { created_by?: string | null }) => ct.created_by)
                            .filter((createdBy: string | null | undefined): createdBy is string => Boolean(createdBy))
                    )
            )
        ];

        const taggedByUsers = new Map<string, { name: string | null; email: string | null }>();
        if (taggedByIds.length > 0) {
            const { data: users, error: usersError } = await databaseRequest(supabase
                .from('users')
                .select('id,name,email')
                .in('id', taggedByIds));

            if (usersError) throw usersError;

            for (const user of users || []) {
                taggedByUsers.set(user.id, {
                    name: user.name,
                    email: user.email
                });
            }
        }

        // Transform contacts to include tags array
        const transformedContacts = contacts?.map(contact => ({
            ...contact,
            name: normalizeContactName(contact.name),
            tags: contact.contact_tags?.map((ct: {
                created_by?: string | null;
                tags: Record<string, unknown>;
            }) => {
                const taggedBy = ct.created_by ? taggedByUsers.get(ct.created_by) : undefined;
                const tagData = ct.tags && typeof ct.tags === 'object' ? ct.tags : {};
                return {
                    ...tagData,
                    tagged_by_user_id: ct.created_by || null,
                    tagged_by_name: taggedBy?.name || taggedBy?.email || null
                };
            }) || [],
            contact_tags: undefined
        })) || [];

        logInfo('Returning contacts response', {
            returnedItems: transformedContacts.length,
            totalMatched: count || 0,
            page,
            pageSize
        });

        return NextResponse.json({
            ...(chronological ? { nextCursor: rawContacts?.length
                ? encodeContactCursor(pageId, humanAgentSort, rawContacts[rawContacts.length - 1].id,
                    rawContacts[rawContacts.length - 1].last_inbound_at)
                : null } : {}),
            items: transformedContacts,
            page,
            pageSize,
            total: includeCount ? count || 0 : null
        } as PaginatedResponse<Contact>, { headers: { 'Cache-Control': 'private, no-store' } });
    } catch (error) {
        if (error instanceof AccessError) return NextResponse.json({ message: error.message }, { status: error.status });
        logError('Error fetching contacts', databaseErrorDetails(error));
        return NextResponse.json(
            { error: 'Failed to fetch contacts', message: 'Contacts are temporarily unavailable. Please retry.' },
            { status: 503 }
        );
    }
}

export const GET = traceFunction('contact_selection', GETImplementation, r => r.ok ? 1 : 0);
