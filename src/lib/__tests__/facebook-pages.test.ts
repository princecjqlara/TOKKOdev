import { afterEach, describe, expect, it, vi } from 'vitest';
import { FACEBOOK_REAUTH_MESSAGE } from '../facebook-permissions';
import {
    getConversationForPsid,
    getPersonalizationHistory,
    getConversationIdForPsid,
    getConversationMessages,
    getFacebookPages,
    getPageConversationsBatch,
    subscribePageToAppWebhook,
    isFacebookReauthRequired
} from '../facebook';

function createJsonResponse(ok: boolean, payload: unknown, status: number = 200, statusText: string = 'OK') {
    return {
        ok,
        status,
        statusText,
        json: vi.fn().mockResolvedValue(payload)
    } as unknown as Response;
}

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('Facebook response deadlines', () => {
    it.each(['conversations', 'subscription'])('bounds a stalled %s response body after its headers arrive', async operation => {
        vi.useFakeTimers();
        const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: () => new Promise(() => {}) });
        vi.stubGlobal('fetch', fetchMock);
        const pending = operation === 'conversations' ? getPageConversationsBatch('page', 'token') : subscribePageToAppWebhook('page', 'token');
        const failed = expect(pending).rejects.toThrow('timed out');
        await vi.advanceTimersByTimeAsync(30_000);
        await failed;
        expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe('conversation checkpoint safety', () => {
    it('rejects an empty continuation token when Facebook advertises another page',async()=>{
        vi.stubGlobal('fetch',vi.fn().mockResolvedValue(createJsonResponse(true,{data:[],paging:{next:'https://graph.facebook.com/next',cursors:{after:''}}})));
        await expect(getPageConversationsBatch('page','token')).rejects.toThrow('pagination is incomplete');
    });
    it.each(['inbox','other','page_done','spam'] as const)('requests Messenger folder %s explicitly',async folder=>{
        const transport=vi.fn().mockResolvedValue(createJsonResponse(true,{data:[]}));vi.stubGlobal('fetch',transport);
        await getPageConversationsBatch('page','token',{folder,includeMessages:true,messageLimit:20});
        const url=new URL(transport.mock.calls[0][0]);
        expect(url.searchParams.get('folder')).toBe(folder);expect(url.searchParams.get('platform')).toBe('messenger');
        expect(url.searchParams.get('fields')).toContain('messages.limit(20)');
    });
    it('rejects an incomplete response instead of treating it as an empty completed scan', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(createJsonResponse(true, {})));
        await expect(getPageConversationsBatch('page_1', 'token')).rejects.toThrow('checkpoint must be retained');
    });
});

describe('getFacebookPages', () => {
    it('rejects failed pagination instead of returning an incomplete manager list', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(createJsonResponse(true, { data: [{ id: 'page_1' }], paging: { next: 'https://graph.facebook.com/next' } }))
            .mockResolvedValueOnce(createJsonResponse(false, { error: { message: 'Unavailable' } }, 503));
        vi.stubGlobal('fetch', fetchMock);
        await expect(getFacebookPages('token')).rejects.toThrow();
        expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
        expect(fetchMock.mock.calls[1][1].signal).toBeInstanceOf(AbortSignal);
    });

    it('rejects repeated pagination instead of waiting indefinitely', async () => {
        const next = 'https://graph.facebook.com/repeated';
        const fetchMock = vi.fn().mockResolvedValue(createJsonResponse(true, { data: [], paging: { next } }));
        vi.stubGlobal('fetch', fetchMock);
        await expect(getFacebookPages('token')).rejects.toThrow('pagination could not be completed');
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('classifies Facebook /me permission failures as reauthorization required', async () => {
        const fetchMock = vi.fn().mockResolvedValue(
            createJsonResponse(
                false,
                {
                    error: {
                        message: "Unsupported get request. Object with ID 'me' does not exist, cannot be loaded due to missing permissions, or does not support this operation.",
                        type: 'GraphMethodException',
                        code: 100
                    }
                },
                400,
                'Bad Request'
            )
        );
        vi.stubGlobal('fetch', fetchMock);

        await expect(getFacebookPages('user token with spaces')).rejects.toMatchObject({
            name: 'FacebookGraphApiError',
            requiresReauth: true,
            message: FACEBOOK_REAUTH_MESSAGE
        });

        const [requestUrl] = fetchMock.mock.calls[0];
        expect((requestUrl as URL).searchParams.get('access_token')).toBe('user token with spaces');
    });

    it('detects reauthorization errors from message text', () => {
        expect(
            isFacebookReauthRequired(
                new Error("Unsupported get request. Object with ID 'me' does not exist due to missing permissions.")
            )
        ).toBe(true);
    });
});

describe('strict conversation reads', () => {
    it('rejects a malformed successful history response during strict contact sync', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(createJsonResponse(true, {})));
        await expect(getConversationMessages('thread', 'token', 500, { throwOnError: true }))
            .rejects.toThrow('incomplete data');
    });

    it('does not follow a history link outside the Facebook Graph host', async () => {
        const fetchMock = vi.fn().mockResolvedValue(createJsonResponse(true, { data: [],
            paging: { next: 'https://unrelated.example/messages?access_token=private-token' } }));
        vi.stubGlobal('fetch', fetchMock);
        await expect(getConversationMessages('thread', 'token', 500, { throwOnError: true }))
            .rejects.toThrow('Unexpected Messenger pagination URL');
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('reuses embedded messages and follows paging links even after a short page', async () => {
        const nextPage = 'https://graph.facebook.com/messages-next';
        const finalPage = 'https://graph.facebook.com/messages-final';
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(createJsonResponse(true, {
                data: [{
                    id: 'message_2', message: 'Second', from: { id: 'page_1' },
                    created_time: '2026-09-09T00:01:00.000Z'
                }],
                paging: { next: finalPage }
            }))
            .mockResolvedValueOnce(createJsonResponse(true, {
                data: [{
                    id: 'message_3', message: 'Third', from: { id: 'psid_1' },
                    created_time: '2026-09-09T00:02:00.000Z'
                }]
            }));
        vi.stubGlobal('fetch', fetchMock);

        const messages = await getConversationMessages(
            'conversation_1',
            'page_token',
            Number.MAX_SAFE_INTEGER,
            {
                throwOnError: true,
                initialPage: {
                    data: [{
                        id: 'message_1', message: 'First', from: { id: 'psid_1' },
                        created_time: '2026-09-09T00:00:00.000Z'
                    }],
                    paging: { next: nextPage }
                }
            }
        );

        expect(messages.map((message) => message.id)).toEqual(['message_1', 'message_2', 'message_3']);
        expect(fetchMock).toHaveBeenNthCalledWith(1, nextPage, expect.any(Object));
        expect(fetchMock).toHaveBeenNthCalledWith(2, finalPage, expect.any(Object));
    });

    it('exports every message when a conversation is longer than the embedded 100-message page', async () => {
        const nextPage = 'https://graph.facebook.com/conversation_1/messages?after=page_2';
        const embeddedMessages = Array.from({ length: 100 }, (_, index) => ({
            id: `message_${index + 1}`,
            message: `Message ${index + 1}`,
            from: { id: index % 2 === 0 ? 'psid_1' : 'page_1' },
            created_time: `2026-09-09T00:${String(index % 60).padStart(2, '0')}:00.000Z`
        }));
        const finalMessages = [101, 102].map((number) => ({
            id: `message_${number}`,
            message: `Message ${number}`,
            from: { id: 'psid_1' },
            created_time: '2026-09-09T02:00:00.000Z'
        }));
        const fetchMock = vi.fn().mockResolvedValue(
            createJsonResponse(true, { data: finalMessages })
        );
        vi.stubGlobal('fetch', fetchMock);

        const messages = await getConversationMessages(
            'conversation_1',
            'page_token',
            Number.MAX_SAFE_INTEGER,
            {
                throwOnError: true,
                initialPage: {
                    data: embeddedMessages,
                    paging: { next: nextPage }
                }
            }
        );

        expect(messages).toHaveLength(102);
        expect(messages.map((message) => message.id)).toEqual([
            ...embeddedMessages.map((message) => message.id),
            'message_101',
            'message_102'
        ]);
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(fetchMock).toHaveBeenCalledWith(nextPage, expect.any(Object));
    });

    it('can include the first page of messages in a conversation batch', async () => {
        const fetchMock = vi.fn().mockResolvedValue(createJsonResponse(true, { data: [] }));
        vi.stubGlobal('fetch', fetchMock);

        await getPageConversationsBatch('page_1', 'page_token', {
            limit: 50,
            includeMessages: true
        });

        const requestUrl = new URL(fetchMock.mock.calls[0][0]);
        expect(requestUrl.searchParams.get('fields')).toContain('messages.limit(100)');
        expect(requestUrl.searchParams.get('limit')).toBe('50');
    });

    it('uses one Graph request for complete embedded AI history', async () => {
        const messages = [{ id: 'm1', message: 'Full message' }];
        const fetchMock = vi.fn().mockResolvedValue(createJsonResponse(true, { data: [{ id: 'thread', messages: { data: messages } }] }));
        vi.stubGlobal('fetch', fetchMock);
        expect(await getPersonalizationHistory('page', 'person', 'token')).toEqual(messages);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('follows a short embedded page through its continuation for personalization', async () => {
        const next = 'https://graph.facebook.com/thread/messages?after=cursor';
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(createJsonResponse(true, { data: [{ id: 'thread', messages: { data: [{ id: 'm1' }], paging: { next } } }] }))
            .mockResolvedValueOnce(createJsonResponse(true, { data: [{ id: 'm2' }] }));
        vi.stubGlobal('fetch', fetchMock);
        expect(await getPersonalizationHistory('page', 'person', 'token')).toEqual([{ id: 'm1' }, { id: 'm2' }]);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('loads a selected contact conversation and its first message page together', async () => {
        const conversation = {
            id: 'conversation_1',
            participants: { data: [{ id: 'psid_1', name: 'Customer' }] },
            messages: { data: [{ id: 'message_1', message: 'Hello' }] }
        };
        const fetchMock = vi.fn().mockResolvedValue(createJsonResponse(true, { data: [conversation] }));
        vi.stubGlobal('fetch', fetchMock);

        await expect(
            getConversationForPsid('page_1', 'psid_1', 'page token', { throwOnError: true })
        ).resolves.toEqual(conversation);

        const requestUrl = new URL(fetchMock.mock.calls[0][0]);
        expect(requestUrl.searchParams.get('user_id')).toBe('psid_1');
        expect(requestUrl.searchParams.get('fields')).toContain('messages.limit(100)');
        expect(requestUrl.searchParams.get('access_token')).toBe('page token');
    });

    it('throws a classified Graph error instead of exporting an incomplete message history', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
            createJsonResponse(
                false,
                {
                    error: {
                        message: 'Error validating access token: Session has expired.',
                        type: 'OAuthException',
                        code: 190
                    }
                },
                400,
                'Bad Request'
            )
        ));

        await expect(
            getConversationMessages('conversation_1', 'expired_token', 500, { throwOnError: true })
        ).rejects.toMatchObject({
            name: 'FacebookGraphApiError',
            requiresReauth: true
        });
    });

    it('throws when a selected contact conversation lookup fails', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
            createJsonResponse(
                false,
                { error: { message: 'Temporarily unavailable', code: 2 } },
                503,
                'Service Unavailable'
            )
        ));

        await expect(
            getConversationIdForPsid('page_1', 'psid_1', 'page_token', { throwOnError: true })
        ).rejects.toMatchObject({
            name: 'FacebookGraphApiError',
            status: 503
        });
    });

    it('skips a stale selected contact when Facebook reports no matching user', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
            createJsonResponse(
                false,
                { error: { message: 'No matching user found', code: 100 } },
                400,
                'Bad Request'
            )
        ));

        await expect(
            getConversationIdForPsid('page_1', 'stale_psid', 'page_token', { throwOnError: true })
        ).resolves.toBeNull();
    });

    it('stops a repeated Facebook message cursor instead of looping forever', async () => {
        const repeatedUrl = 'https://graph.facebook.com/repeated-page';
        const messages = Array.from({ length: 100 }, (_, index) => ({
            id: `message_${index}`,
            message: `Message ${index}`,
            from: { id: 'psid_1' },
            created_time: '2026-08-24T00:00:00.000Z'
        }));
        vi.stubGlobal('fetch', vi.fn()
            .mockResolvedValueOnce(createJsonResponse(true, {
                data: messages,
                paging: { next: repeatedUrl }
            }))
            .mockResolvedValueOnce(createJsonResponse(true, {
                data: messages,
                paging: { next: repeatedUrl }
            }))
        );

        await expect(
            getConversationMessages('conversation_1', 'page_token', 500, { throwOnError: true })
        ).rejects.toThrow('repeated message-history cursor');
    });
});
