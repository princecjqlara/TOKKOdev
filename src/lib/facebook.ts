import { measuredFetch as fetch } from './operation-telemetry';
import { FacebookPage, FacebookConversation } from '@/types';
import { FACEBOOK_REAUTH_MESSAGE } from './facebook-permissions';
import { isFacebookReauthMessage } from './facebook-errors';
import type { TemplateMediaType } from './facebook-templates';
import { getUtilityTemplateParameterValidationError } from './send-errors';
import { requestWithTimeout } from './request-timeout';
import { readMetaDeliveryFeedback, type MetaDeliveryFeedback, type MetaQuotaScope } from './meta-delivery-feedback';
import { waitForFacebookSendSlot } from './facebook-send-pacing';

// Re-export templates from dedicated file
export { UTILITY_TEMPLATES } from './facebook-templates';

const FACEBOOK_GRAPH_URL = 'https://graph.facebook.com/v21.0';
const FACEBOOK_READ_TIMEOUT_MS = 30_000;

type FacebookGraphErrorBody = {
    error?: {
        message?: string;
        type?: string;
        code?: number;
        is_transient?: boolean;
        error_subcode?: number;
        error_user_msg?: string;
        error_data?: {
            details?: string;
        };
    };
};

export class FacebookGraphApiError extends Error {
    retryAfterMs?: number;
    usagePercent?: number;
    scope?: MetaQuotaScope;
    scopeKey?: string;
    retryScope?: MetaQuotaScope;
    retryScopeKey?: string;
    businessKeys?: string[];
    status: number;
    code?: number;
    subcode?: number;
    type?: string;
    requiresReauth: boolean;
    isTransient: boolean;
    raw: unknown;

    constructor(
        message: string,
        options: {
            status: number;
            code?: number;
            subcode?: number;
            type?: string;
            requiresReauth?: boolean;
            isTransient?: boolean;
            raw?: unknown;
        }
    ) {
        super(message);
        this.name = 'FacebookGraphApiError';
        this.status = options.status;
        this.code = options.code;
        this.subcode = options.subcode;
        this.type = options.type;
        this.requiresReauth = Boolean(options.requiresReauth);
        this.isTransient = options.isTransient === true;
        this.raw = options.raw;
    }
}

function isMissingConversationParticipant(error: FacebookGraphApiError): boolean {
    if (error.requiresReauth) return false;
    const message = error.message.toLowerCase();

    return (
        message.includes('no matching user') ||
        message.includes('user not found') ||
        message.includes('cannot find the user')
    );
}

function isFacebookPageAuthorizationFailure(body: FacebookGraphErrorBody, endpoint: string) {
    const message = body.error?.message?.toLowerCase() || '';
    const code = body.error?.code;

    return (
        code === 190 ||
        isFacebookReauthMessage(message) ||
        (
            endpoint.includes('/me/accounts') &&
            message.includes('unsupported get request') &&
            message.includes('object with id') &&
            message.includes('me')
        )
    );
}

export function isFacebookReauthRequired(error: unknown) {
    if (error instanceof FacebookGraphApiError) {
        return error.requiresReauth;
    }

    const message = error instanceof Error ? error.message.toLowerCase() : String(error || '').toLowerCase();
    return isFacebookReauthMessage(message);
}

async function readFacebookError(response: Response, endpoint: string, parsedBody?: FacebookGraphErrorBody) {
    const body = parsedBody ?? await response
        .json()
        .catch(() => ({} as FacebookGraphErrorBody));
    const error = body.error;
    const message =
        error?.error_user_msg ||
        error?.message ||
        `HTTP ${response.status}: ${response.statusText || 'Facebook Graph request failed'}`;
    const requiresReauth = isFacebookPageAuthorizationFailure(body, endpoint);

    return Object.assign(new FacebookGraphApiError(
        requiresReauth ? FACEBOOK_REAUTH_MESSAGE : message,
        {
            status: response.status,
            code: error?.code,
            subcode: error?.error_subcode,
            type: error?.type,
            requiresReauth,
            isTransient: error?.is_transient === true,
            raw: body
        }
    ), readMetaDeliveryFeedback(response.headers));
}

async function fetchFacebookJson(input: string, init: RequestInit, timeoutMs: number, message: string, signal?: AbortSignal,
    beforeFetch?: () => Promise<void>) {
    return requestWithTimeout(async requestSignal => {
        if (beforeFetch) await beforeFetch();
        requestSignal.throwIfAborted();
        const response = await fetch(input, { ...init, signal: requestSignal });
        const body = await response.json().catch(error => {
            if (response.ok) throw error;
            return {};
        });
        return { response, body };
    }, timeoutMs, message, signal);
}

async function fetchFacebookRead(input: string, timeoutMs: number = FACEBOOK_READ_TIMEOUT_MS, signal?: AbortSignal) {
    return fetchFacebookJson(input, {}, timeoutMs, `Facebook read request timed out after ${timeoutMs / 1000} seconds`, signal);
}

// Get user's Facebook pages (including business pages)
// /me/accounts returns all pages the user manages, including business pages
export async function getFacebookPages(userAccessToken: string): Promise<FacebookPage[]> {
    try {
        const deadline = Date.now() + 30_000;
        const pagesUrl = new URL(`${FACEBOOK_GRAPH_URL}/me/accounts`);
        pagesUrl.searchParams.set('fields', 'id,name,access_token,category,picture,tasks');
        pagesUrl.searchParams.set('limit', '100');
        pagesUrl.searchParams.set('access_token', userAccessToken);

        // Fetch all pages - this includes regular pages and business pages the user manages
        const response = await fetch(pagesUrl, { signal: AbortSignal.timeout(10_000) });

        if (!response.ok) {
            throw await readFacebookError(response, '/me/accounts');
        }

        const data = await response.json();
        const pages = data.data || [];

        // Handle pagination if there are more than 100 pages
        let nextUrl = data.paging?.next;
        const seenUrls = new Set<string>([pagesUrl.toString()]);
        while (nextUrl) {
            if (seenUrls.has(nextUrl) || seenUrls.size >= 100) throw new Error('Facebook Page pagination could not be completed.');
            const remainingMs = deadline - Date.now();
            if (remainingMs <= 0) throw new Error('Facebook Page lookup timed out.');
            seenUrls.add(nextUrl);
            const nextResponse = await fetch(nextUrl, { signal: AbortSignal.timeout(Math.min(10_000, remainingMs)) });
            if (!nextResponse.ok) throw await readFacebookError(nextResponse, '/me/accounts');
            const nextData = await nextResponse.json();
            if (nextData.data) pages.push(...nextData.data);
            nextUrl = nextData.paging?.next;
        }

        console.log(`Fetched ${pages.length} Facebook pages (including business pages if available)`);
        return pages;
    } catch (error) {
        console.error('Error fetching Facebook pages:', error);
        throw error;
    }
}

// Get conversations for a page (handles pagination)
// If sinceTimestamp is provided, only fetches conversations updated after that time
export async function getPageConversations(
    pageId: string,
    pageAccessToken: string,
    limit: number = 100,
    fetchAll: boolean = true, // Set to true to fetch ALL conversations
    sinceTimestamp?: string // ISO timestamp - only fetch conversations updated after this
): Promise<FacebookConversation[]> {
    const allConversations: FacebookConversation[] = [];

    // Build initial URL with optional since parameter
    let baseUrl = `${FACEBOOK_GRAPH_URL}/${pageId}/conversations?fields=id,participants,updated_time&limit=${limit}&access_token=${pageAccessToken}`;

    // Add since parameter if provided (Facebook uses Unix timestamp)
    if (sinceTimestamp) {
        const sinceDate = new Date(sinceTimestamp);
        const unixTimestamp = Math.floor(sinceDate.getTime() / 1000);
        baseUrl += `&since=${unixTimestamp}`;
    }

    let nextUrl: string | null = baseUrl;
    const seenPageUrls = new Set<string>();

    let pageCount = 0;
    while (nextUrl) {
        if (seenPageUrls.has(nextUrl)) {
            console.warn('Facebook conversation pagination returned a repeated page URL; stopping to avoid a loop');
            break;
        }
        seenPageUrls.add(nextUrl);

        pageCount++;
        const { response: res, body } = await fetchFacebookRead(nextUrl);

        if (!res.ok) {
            throw await readFacebookError(res, `/${pageId}/conversations`, body);
        }

        const responseData: { data?: FacebookConversation[]; paging?: { next?: string } } = body;
        if (!Array.isArray(responseData.data)) throw new Error('Facebook conversations response is incomplete');
        const conversations = responseData.data || [];

        console.log(`📄 Facebook API page ${pageCount}: fetched ${conversations.length} conversations (total so far: ${allConversations.length + conversations.length})`);

        // If using since parameter, filter out conversations older than sinceTimestamp
        if (sinceTimestamp && conversations.length > 0) {
            const sinceDate = new Date(sinceTimestamp);
            const filtered = conversations.filter(conv => {
                if (!conv.updated_time) return false;
                const convDate = new Date(conv.updated_time);
                return convDate >= sinceDate;
            });
            allConversations.push(...filtered);

            console.log(`📄 After filtering by sinceTimestamp: ${filtered.length} valid conversations (${conversations.length - filtered.length} filtered out)`);

            // If we got filtered results, we might have hit old conversations - stop pagination
            if (filtered.length < conversations.length) {
                console.log(`📄 Stopping pagination: hit conversations older than sinceTimestamp`);
                break;
            }
        } else {
            allConversations.push(...conversations);
        }

        // Check if we should continue pagination
        if (fetchAll && responseData.paging?.next) {
            nextUrl = responseData.paging.next;
            console.log(`📄 Continuing pagination: ${allConversations.length} conversations fetched so far`);
        } else {
            nextUrl = null;
            console.log(`📄 Pagination complete: no more pages available`);
        }

        // Repeated page URLs are checked above; otherwise continue until Facebook
        // returns no next page.
    }

    console.log(`✅ Total conversations fetched: ${allConversations.length} across ${pageCount} pages`);

    return allConversations;
}

export type PageConversationBatch = {
    conversations: FacebookConversation[];
    nextCursor: string | null;
};

export async function getPageConversationsBatch(
    pageId: string,
    pageAccessToken: string,
    options: {
        limit?: number;
        after?: string | null;
        sinceTimestamp?: string;
        signal?: AbortSignal;
        includeMessages?: boolean;
        folder?: 'inbox' | 'other' | 'page_done' | 'spam';
        messageLimit?: number;
    } = {}
): Promise<PageConversationBatch> {
    const limit = options.limit || 100;
    const messageLimit = Math.max(1,Math.min(100,Math.floor(options.messageLimit || 100)));
    const fields = options.includeMessages
        ? `id,participants,updated_time,messages.limit(${messageLimit}){id,message,from,created_time}`
        : 'id,participants,updated_time';
    let url = `${FACEBOOK_GRAPH_URL}/${pageId}/conversations?fields=${encodeURIComponent(fields)}&limit=${limit}&access_token=${pageAccessToken}`;
    if (options.folder) url += `&folder=${encodeURIComponent(options.folder)}&platform=messenger`;

    if (options.after) {
        url += `&after=${encodeURIComponent(options.after)}`;
    }

    if (options.sinceTimestamp) {
        const sinceDate = new Date(options.sinceTimestamp);
        const unixTimestamp = Math.floor(sinceDate.getTime() / 1000);
        url += `&since=${unixTimestamp}`;
    }

    const { response, body } = await fetchFacebookRead(url, FACEBOOK_READ_TIMEOUT_MS, options.signal);

    if (!response.ok) {
        throw await readFacebookError(response, `/${pageId}/conversations`, body);
    }

    const responseData: {
        data?: FacebookConversation[];
        paging?: {
            next?: string;
            cursors?: {
                after?: string;
            };
        };
    } = body;

    if (!Array.isArray(responseData.data)) throw new Error('Facebook conversations response is incomplete; checkpoint must be retained');
    if (responseData.paging?.next && (typeof responseData.paging.cursors?.after !== 'string' || !responseData.paging.cursors.after.trim())) {
        throw new Error('Facebook conversations pagination is incomplete; checkpoint must be retained');
    }
    const rawConversations = responseData.data;
    let conversations = rawConversations;
    let nextCursor =
        typeof responseData.paging?.cursors?.after === 'string' && responseData.paging.next
            ? responseData.paging.cursors.after
            : null;

    if (options.sinceTimestamp && rawConversations.length > 0) {
        const sinceDate = new Date(options.sinceTimestamp);
        conversations = rawConversations.filter(conv => {
            if (!conv.updated_time) return false;
            const convDate = new Date(conv.updated_time);
            return convDate >= sinceDate;
        });

        if (conversations.length < rawConversations.length) {
            nextCursor = null;
        }
    }

    return {
        conversations,
        nextCursor
    };
}

// Get user profile from PSID
export async function getUserProfile(
    psid: string,
    pageAccessToken: string,
    options: { timeoutMs?: number } = {}
): Promise<{ id: string; name?: string; first_name?: string; last_name?: string; profile_pic?: string }> {
    const { response, body } = await fetchFacebookRead(
        `${FACEBOOK_GRAPH_URL}/${psid}?fields=id,name,first_name,last_name,profile_pic&access_token=${pageAccessToken}`,
        options.timeoutMs
    );

    if (!response.ok) {
        throw new Error(body.error?.message || 'Failed to fetch user profile');
    }

    return body;
}

// Subscribe a page to this app's webhook events
export async function subscribePageToAppWebhook(
    pageId: string,
    pageAccessToken: string,
    subscribedFields: string[] = ['messages', 'messaging_postbacks', 'message_echoes']
): Promise<void> {
    const formData = new URLSearchParams();
    formData.set('access_token', pageAccessToken);

    if (subscribedFields.length > 0) {
        formData.set('subscribed_fields', subscribedFields.join(','));
    }

    const { response, result } = await requestWithTimeout(async signal => {
        const response = await fetch(
            `${FACEBOOK_GRAPH_URL}/${pageId}/subscribed_apps`,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded'
                },
                body: formData.toString(),
                signal
            }
        );

        const result = await response
            .json()
            .catch(() => ({} as { error?: { message?: string }; success?: boolean }));
        return { response, result };
    }, 8_000, 'Facebook webhook subscription timed out');

    if (!response.ok) {
        const errorMessage =
            result.error?.message ||
            `HTTP ${response.status}: ${response.statusText}`;
        throw new Error(errorMessage);
    }

    if (!result.success) {
        throw new Error('Facebook did not confirm webhook subscription for this page');
    }
}

// Send message to a contact
// messagingType: 
//   'RESPONSE' - within 24h window (plain text)
//   'HUMAN_AGENT' - within 7-day window (plain text with tag)
//   'UTILITY' - outside 7-day window (requires template)
const DEFAULT_UTILITY_TEMPLATE = 'account_general_notification';
const DEFAULT_UTILITY_LANGUAGE = 'en_US';
const FACEBOOK_SEND_TIMEOUT_MS = 20_000;

export async function takeThreadControl(
    pageAccessToken: string,
    recipientPsid: string,
    metadata: string = 'Tokko campaign delivery'
): Promise<void> {
    const endpoint = '/me/take_thread_control';
    const { response, body: result } = await fetchFacebookJson(
        `${FACEBOOK_GRAPH_URL}${endpoint}?access_token=${pageAccessToken}`,
        {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ recipient: { id: recipientPsid }, metadata })
        },
        FACEBOOK_SEND_TIMEOUT_MS,
        `Facebook thread-control request timed out after ${FACEBOOK_SEND_TIMEOUT_MS / 1000} seconds`
    );

    if (!response.ok) {
        throw await readFacebookError(response, endpoint, result);
    }

    if (result?.success !== true) {
        throw new Error('Facebook did not confirm thread control');
    }
}

export async function sendMessage(
    pageId: string,
    pageAccessToken: string,
    recipientPsid: string,
    messageText: string,
    messagingType: 'RESPONSE' | 'HUMAN_AGENT' | 'UTILITY' = 'HUMAN_AGENT',
    templateName?: string,
    templateLanguage: string = DEFAULT_UTILITY_LANGUAGE,
    templateBodyParameters?: string[],
    templateButtons?: Array<{ type: 'URL'; text: string; url: string } | { type: 'POSTBACK'; text: string; payload: string }>,
    templateMediaHeader?: { type: TemplateMediaType; url: string }
): Promise<{ message_id: string; deliveryFeedback?: MetaDeliveryFeedback }> {
    // Build the request payload based on messaging type
    let bodyPayload: Record<string, unknown>;

    const responseButtons = messagingType === 'RESPONSE' && Array.isArray(templateButtons)
        ? templateButtons
            .map((button) => {
                const title = typeof button.text === 'string' ? button.text.trim() : '';
                if (!title) return null;

                if (button.type === 'URL') {
                    const url = typeof button.url === 'string' ? button.url.trim() : '';
                    if (!url) return null;

                    return {
                        type: 'web_url' as const,
                        title,
                        url
                    };
                }

                const payload = typeof button.payload === 'string' && button.payload.trim().length > 0
                    ? button.payload.trim()
                    : title;

                return {
                    type: 'postback' as const,
                    title,
                    payload
                };
            })
            .filter((button): button is { type: 'web_url'; title: string; url: string } | { type: 'postback'; title: string; payload: string } => button !== null)
            .slice(0, 3)
        : [];

    if (messagingType === 'UTILITY') {
        const invalidParameter = (templateBodyParameters || [messageText])
            .map(getUtilityTemplateParameterValidationError)
            .find((validationError): validationError is string => Boolean(validationError));
        if (invalidParameter) {
            throw new Error(invalidParameter);
        }

        // Utility message with template - no time window restrictions
        const template = templateName || DEFAULT_UTILITY_TEMPLATE;
        const templatePayload: Record<string, unknown> = {
            name: template,
            language: { code: templateLanguage }
        };
        const components: Array<Record<string, unknown>> = [];

        if (templateMediaHeader) {
        components.push({
            type: 'header',
            parameters: [
                {
                    type: templateMediaHeader.type,
                    url: templateMediaHeader.url
                }
            ]
        });
        }

        if (Array.isArray(templateBodyParameters) && templateBodyParameters.length > 0) {
            // Use explicitly provided body parameters (string array)
            components.push({
                type: 'body',
                parameters: templateBodyParameters.map((text) => ({
                    type: 'text',
                    text
                }))
            });
        } else if (!Array.isArray(templateBodyParameters)) {
            // Fallback: use messageText as single parameter (only when no explicit params provided)
            components.push({
                type: 'body',
                parameters: [
                    { type: 'text', text: messageText }
                ]
            });
        }
        // When templateBodyParameters is an empty array, omit components entirely
        // (template has no variable parameters)
        if (components.length > 0) {
            templatePayload.components = components;
        }

        bodyPayload = {
            recipient: { id: recipientPsid },
            messaging_type: 'UTILITY',
            message: {
                template: templatePayload
            }
        };
    } else if (messagingType === 'HUMAN_AGENT') {
        // HUMAN_AGENT tag - allows messaging within 7-day window
        bodyPayload = {
            recipient: { id: recipientPsid },
            messaging_type: 'MESSAGE_TAG',
            tag: 'HUMAN_AGENT',
            message: { text: messageText }
        };
    } else {
        // RESPONSE - standard messaging within 24-hour window
        if (responseButtons.length > 0) {
            bodyPayload = {
                recipient: { id: recipientPsid },
                messaging_type: 'RESPONSE',
                message: {
                    attachment: {
                        type: 'template',
                        payload: {
                            template_type: 'button',
                            text: messageText,
                            buttons: responseButtons
                        }
                    }
                }
            };
        } else {
            bodyPayload = {
                recipient: { id: recipientPsid },
                messaging_type: 'RESPONSE',
                message: { text: messageText }
            };
        }
    }

    // Facebook Messenger API endpoint - use /me/messages with page access token.
    // A stalled upstream request must not consume the entire campaign function
    // lifetime and prevent its completed recipient statuses from being saved.
    const { response, body: result } = await fetchFacebookJson(
        `${FACEBOOK_GRAPH_URL}/me/messages?access_token=${pageAccessToken}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(bodyPayload) },
        FACEBOOK_SEND_TIMEOUT_MS,
        `Facebook send timed out after ${FACEBOOK_SEND_TIMEOUT_MS / 1000} seconds`,
        undefined, () => waitForFacebookSendSlot(pageId, templateMediaHeader?.type === 'video')
    );

    if (!response.ok) {
        const facebookError = await readFacebookError(response, '/me/messages', result);
        console.error('🔴 Facebook send message error:', {
            pageId,
            recipientPsid,
            status: response.status,
            error: facebookError.message,
            code: facebookError.code,
            subcode: facebookError.subcode
        });
        throw facebookError;
    }

    console.log('✅ Message sent successfully:', {
        pageId,
        recipientPsid,
        messageId: result.message_id
    });
    const deliveryFeedback = readMetaDeliveryFeedback(response.headers);
    return deliveryFeedback ? { ...result, deliveryFeedback } : result;
}

export async function sendMessengerMediaAttachment(
    pageId: string,
    pageAccessToken: string,
    recipientPsid: string,
    media: { type: 'image' | 'video' | 'audio' | 'file'; url: string },
    messagingType: 'RESPONSE' | 'HUMAN_AGENT' = 'RESPONSE'
): Promise<{ message_id: string; attachment_id?: string }> {
    const bodyPayload: Record<string, unknown> = {
        recipient: { id: recipientPsid },
        message: {
            attachment: {
                type: media.type,
                payload: {
                    url: media.url,
                    is_reusable: true
                }
            }
        }
    };

    if (messagingType === 'HUMAN_AGENT') {
        bodyPayload.messaging_type = 'MESSAGE_TAG';
        bodyPayload.tag = 'HUMAN_AGENT';
    } else {
        bodyPayload.messaging_type = 'RESPONSE';
    }

    const { response, body: result } = await fetchFacebookJson(
        `${FACEBOOK_GRAPH_URL}/me/messages?access_token=${pageAccessToken}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(bodyPayload) },
        FACEBOOK_SEND_TIMEOUT_MS,
        `Facebook media send timed out after ${FACEBOOK_SEND_TIMEOUT_MS / 1000} seconds`,
        undefined, () => waitForFacebookSendSlot(pageId, media.type === 'video' || media.type === 'audio')
    );

    if (!response.ok) {
        const errorData = result;
        const errorMessage = errorData.error?.message || `HTTP ${response.status}: ${response.statusText}`;
        console.error('🔴 Facebook send media attachment error:', {
            pageId,
            recipientPsid,
            status: response.status,
            error: errorMessage,
            fullError: errorData
        });
        throw new Error(errorMessage);
    }

    return result;
}

// Message type for conversation history
export interface ConversationMessage {
    id: string;
    message: string;
    from: {
        id: string;
        name?: string;
    };
    created_time: string;
}

export type ConversationMessagePage = {
    data?: ConversationMessage[];
    paging?: { next?: string };
};

// Get conversation messages for AI context - fetches ALL messages using pagination
export async function getConversationMessages(
    conversationId: string,
    pageAccessToken: string,
    maxMessages: number = 500, // Safety limit to prevent infinite loops
    options: { throwOnError?: boolean; initialPage?: ConversationMessagePage; timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<ConversationMessage[]> {
    const allMessages: ConversationMessage[] = options.initialPage?.data
        ? [...options.initialPage.data]
        : [];
    let nextUrl: string | null = options.initialPage
        ? options.initialPage.paging?.next || null
        : `${FACEBOOK_GRAPH_URL}/${conversationId}/messages?fields=id,message,from,created_time&limit=100&access_token=${pageAccessToken}`;
    const seenPageUrls = new Set<string>();

    try {
        while (nextUrl && allMessages.length < maxMessages) {
            const historyUrl = new URL(nextUrl);
            if (historyUrl.protocol !== 'https:' || historyUrl.hostname !== 'graph.facebook.com' || historyUrl.username || historyUrl.password) {
                throw new Error('Unexpected Messenger pagination URL');
            }
            if (seenPageUrls.has(nextUrl)) {
                const paginationError = new Error(
                    `Facebook returned a repeated message-history cursor for conversation ${conversationId}`
                );
                if (options.throwOnError) throw paginationError;
                console.warn('⚠️ Stopping repeated conversation message pagination:', conversationId);
                break;
            }
            seenPageUrls.add(nextUrl);

            const { response: fetchResponse, body } = await fetchFacebookRead(nextUrl, options.timeoutMs, options.signal);

            if (!fetchResponse.ok) {
                const graphError = await readFacebookError(fetchResponse, `/${conversationId}/messages`, body);
                if (options.throwOnError) throw graphError;
                console.warn('⚠️ Failed to fetch conversation messages:', graphError.message);
                break;
            }

            const responseData: { data?: ConversationMessage[]; paging?: { next?: string } } = body;
            if (options.throwOnError && !Array.isArray(responseData.data)) throw new Error('Messenger history returned incomplete data');
            const messages = responseData.data || [];
            allMessages.push(...messages);

            // Check for next page
            nextUrl = responseData.paging?.next || null;

            // Facebook's paging link is authoritative. A short page can still
            // have a next page, so stopping based on row count can lose messages.
        }

        console.log(`📨 Fetched ${allMessages.length} total messages for conversation ${conversationId}`);
        return allMessages;
    } catch (error) {
        if (options.throwOnError) throw error;
        console.warn('⚠️ Error fetching conversation messages:', error);
        return allMessages; // Return what we have so far
    }
}

// Get conversation ID for a contact (PSID)
export async function getConversationIdForPsid(
    pageId: string,
    psid: string,
    pageAccessToken: string,
    options: { throwOnError?: boolean } = {}
): Promise<string | null> {
    try {
        // Construct the conversation ID format used by Facebook
        // Format: t_<psid> for messenger conversations
        const { response, body } = await fetchFacebookRead(
            `${FACEBOOK_GRAPH_URL}/${pageId}/conversations?user_id=${psid}&fields=id&access_token=${pageAccessToken}`
        );

        if (!response.ok) {
            const graphError = await readFacebookError(response, `/${pageId}/conversations`, body);
            if (options.throwOnError && !isMissingConversationParticipant(graphError)) throw graphError;
            console.warn('⚠️ Failed to find conversation for PSID:', psid);
            return null;
        }

        const data = body;
        if (data.data && data.data.length > 0) {
            return data.data[0].id;
        }
        return null;
    } catch (error) {
        if (options.throwOnError) throw error;
        console.warn('⚠️ Error finding conversation ID:', error);
        return null;
    }
}

/**
 * Looks up a contact's conversation and embeds its first message page in the
 * same Graph request. Exporters can therefore avoid a second request for the
 * common case where the conversation has at most 100 messages.
 */
export async function getConversationForPsid(
    pageId: string,
    psid: string,
    pageAccessToken: string,
    options: { throwOnError?: boolean; timeoutMs?: number } = {}
): Promise<FacebookConversation | null> {
    try {
        const fields = 'id,participants,updated_time,messages.limit(100){id,message,from,created_time}';
        const url = new URL(`${FACEBOOK_GRAPH_URL}/${pageId}/conversations`);
        url.searchParams.set('user_id', psid);
        url.searchParams.set('fields', fields);
        url.searchParams.set('access_token', pageAccessToken);
        const { response, body } = await fetchFacebookRead(url.toString(), options.timeoutMs);

        if (!response.ok) {
            const graphError = await readFacebookError(response, `/${pageId}/conversations`, body);
            if (options.throwOnError && !isMissingConversationParticipant(graphError)) throw graphError;
            console.warn('⚠️ Failed to find conversation for PSID:', psid);
            return null;
        }

        const data: { data?: FacebookConversation[] } = body;
        return data.data?.[0] || null;
    } catch (error) {
        if (options.throwOnError) throw error;
        console.warn('⚠️ Error finding conversation for PSID:', error);
        return null;
    }
}

export async function getPersonalizationHistory(pageId: string, psid: string, token: string, maxMessages?: number) {
    try {
        const thread = await getConversationForPsid(pageId, psid, token, { throwOnError: true });
        if (!thread?.id) return [];
        return await getConversationMessages(thread.id, token, maxMessages, {
            initialPage: Array.isArray(thread.messages?.data) ? thread.messages : undefined
        });
    } catch (error) {
        // Some Graph configurations allow an ID lookup and direct history reads but reject nested fields.
        if (error instanceof FacebookGraphApiError && !error.requiresReauth && !error.isTransient &&
            [10, 100, 200].includes(error.code ?? 0)) {
            const id = await getConversationIdForPsid(pageId, psid, token);
            if (id) return getConversationMessages(id, token, maxMessages);
        }
        return [];
    }
}

// Generate verify token from app secret and app id
export function generateVerifyToken(appSecret: string, appId: string): string {
    const crypto = require('crypto');
    return crypto
        .createHash('sha256')
        .update(`${appSecret}:${appId}`)
        .digest('hex')
        .substring(0, 32); // Use first 32 chars for simplicity
}

// Verify webhook signature
export function verifyWebhookSignature(
    payload: string,
    signature: string,
    appSecret: string
): boolean {
    if (!payload || !signature || !appSecret) return false;

    const crypto = require('crypto');
    const expectedSignature = 'sha256=' + crypto
        .createHmac('sha256', appSecret)
        .update(payload)
        .digest('hex');

    const sigBuf = Buffer.from(signature);
    const expectedBuf = Buffer.from(expectedSignature);
    if (sigBuf.length !== expectedBuf.length) return false;

    return crypto.timingSafeEqual(sigBuf, expectedBuf);
}

// Utility message template types
export interface UtilityTemplate {
    name: string;
    language: string;
    category: string;
    components: TemplateComponent[];
}

export interface TemplateComponent {
    type: 'BODY' | 'HEADER' | 'BUTTONS';
    text?: string;
    format?: 'TEXT' | 'IMAGE' | 'VIDEO';
    example?: {
        body_text?: string[][];
        header_text?: string[];
        header_handle?: string[];
    };
    buttons?: TemplateButton[];
}

export interface TemplateButton {
    type: 'URL' | 'POSTBACK';
    text: string;
    url?: string;
    payload?: string;
    example?: {
        url_suffix_example?: string;
    };
}

// Create utility message template
export async function createUtilityTemplate(
    pageId: string,
    pageAccessToken: string,
    template: UtilityTemplate
): Promise<{ id: string; status: string; category: string }> {
    const response = await fetch(
        `${FACEBOOK_GRAPH_URL}/${pageId}/message_templates?access_token=${pageAccessToken}`,
        {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(template)
        }
    );

    if (!response.ok) {
        const errorData = await response.json().catch(() => ({ error: { message: 'Unknown error' } }));
        const errorMessage = errorData.error?.message || `HTTP ${response.status}: ${response.statusText}`;
        const errorCode = errorData.error?.code;
        const errorSubcode = errorData.error?.error_subcode;
        const errorDetails =
            errorData.error?.error_data?.details ||
            errorData.error?.error_user_msg ||
            null;
        const diagnosticParts = [
            errorMessage,
            typeof errorCode !== 'undefined' ? `code=${errorCode}` : null,
            typeof errorSubcode !== 'undefined' ? `subcode=${errorSubcode}` : null,
            errorDetails ? `details=${errorDetails}` : null
        ].filter(Boolean);
        const diagnosticMessage = diagnosticParts.join(' | ');

        console.error('🔴 Facebook create template error:', {
            pageId,
            templateName: template.name,
            status: response.status,
            error: diagnosticMessage,
            fullError: errorData
        });
        throw new Error(diagnosticMessage);
    }

    const result = await response.json();
    console.log('✅ Template created successfully:', {
        pageId,
        templateName: template.name,
        templateId: result.id,
        status: result.status
    });
    return result;
}

// Get page's existing templates
export async function getPageTemplates(
    pageId: string,
    pageAccessToken: string
): Promise<any[]> {
    const allTemplates: any[] = [];
    const templatePositions = new Map<string, number>();
    const visitedUrls = new Set<string>();
    let nextUrl: string | null =
        `${FACEBOOK_GRAPH_URL}/${pageId}/message_templates` +
        `?fields=id,name,language,status,category,components` +
        `&limit=100&access_token=${pageAccessToken}`;

    while (nextUrl) {
        if (visitedUrls.has(nextUrl)) {
            throw new Error('Facebook repeated a template pagination cursor');
        }
        visitedUrls.add(nextUrl);
        const { response, body } = await fetchFacebookRead(nextUrl);

        if (!response.ok) {
            const errorData = body;
            const errorMessage = errorData.error?.message || 'Failed to fetch templates';
            const errorCode = errorData.error?.code;
            const errorSubcode = errorData.error?.error_subcode;
            const errorDetails =
                errorData.error?.error_data?.details ||
                errorData.error?.error_user_msg ||
                null;
            const diagnosticParts = [
                errorMessage,
                typeof errorCode !== 'undefined' ? `code=${errorCode}` : null,
                typeof errorSubcode !== 'undefined' ? `subcode=${errorSubcode}` : null,
                errorDetails ? `details=${errorDetails}` : null
            ].filter(Boolean);
            throw Object.assign(new Error(diagnosticParts.join(' | ')), {
                status: response.status, code: errorCode, subcode: errorSubcode
            }, readMetaDeliveryFeedback(response.headers));
        }

        const data: { data?: any[]; paging?: { next?: string } } = body;
        for (const template of data.data || []) {
            const language = typeof template.language === 'string' ? template.language : template.language?.code || '';
            const key = template.id ? `id:${template.id}` : template.name ? `name:${template.name}:${language}` : null;
            const position = key ? templatePositions.get(key) : undefined;
            if (typeof position === 'number') {
                allTemplates[position] = template;
            } else {
                if (key) templatePositions.set(key, allTemplates.length);
                allTemplates.push(template);
            }
        }
        nextUrl = data.paging?.next || null;
    }

    return allTemplates;
}

// Send utility message using template (supports multiple body parameters for {{1}}/{{2}} format)
export async function sendUtilityMessage(
    pageId: string,
    pageAccessToken: string,
    recipientPsid: string,
    templateName: string,
    languageCode: string,
    bodyTexts: string | string[],
    mediaHeader?: { type: TemplateMediaType; url: string }
): Promise<{ message_id: string; recipient_id: string }> {
    const textsArray = Array.isArray(bodyTexts) ? bodyTexts : [bodyTexts];
    const invalidParameter = textsArray
        .map(getUtilityTemplateParameterValidationError)
        .find((validationError): validationError is string => Boolean(validationError));
    if (invalidParameter) {
        throw new Error(invalidParameter);
    }
    const parameters = textsArray.map((text) => ({ type: 'text' as const, text }));
    const components: Array<Record<string, unknown>> = [];

    if (mediaHeader) {
        components.push({
            type: 'header',
            parameters: [
                {
                    type: mediaHeader.type,
                    url: mediaHeader.url
                }
            ]
        });
    }

    if (parameters.length > 0) {
        components.push({
            type: 'body',
            parameters
        });
    }

    const templatePayload: Record<string, unknown> = {
        name: templateName,
        language: { code: languageCode }
    };

    if (components.length > 0) {
        templatePayload.components = components;
    }

    const { response, body: result } = await fetchFacebookJson(
        `${FACEBOOK_GRAPH_URL}/${pageId}/messages?access_token=${pageAccessToken}`,
        {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                recipient: { id: recipientPsid },
                messaging_type: 'UTILITY',
                message: {
                    template: templatePayload
                }
            })
        },
        FACEBOOK_SEND_TIMEOUT_MS,
        `Facebook utility send timed out after ${FACEBOOK_SEND_TIMEOUT_MS / 1000} seconds`,
        undefined, () => waitForFacebookSendSlot(pageId, mediaHeader?.type === 'video')
    );

    if (!response.ok) {
        const errorData = result;
        const errorMessage = errorData.error?.message || `HTTP ${response.status}: ${response.statusText}`;
        console.error('🔴 Facebook send utility message error:', {
            pageId,
            recipientPsid,
            templateName,
            status: response.status,
            error: errorMessage,
            fullError: errorData
        });
        throw new Error(errorMessage);
    }

    console.log('✅ Utility message sent successfully:', {
        pageId,
        recipientPsid,
        templateName,
        messageId: result.message_id
    });
    return result;
}
