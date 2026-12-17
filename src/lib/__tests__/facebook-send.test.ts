import { afterEach, describe, expect, it, vi } from 'vitest';
import { getPageTemplates, sendMessage, sendMessengerMediaAttachment, sendUtilityMessage, takeThreadControl } from '../facebook';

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

describe('complete Facebook send deadlines', () => {
    it('reuses only static template content and keeps recipients, languages and media isolated', async () => {
        const transport = vi.fn().mockResolvedValue(createJsonResponse(true, { message_id: 'ok' }));
        vi.stubGlobal('fetch', transport);
        const params = ['Hello "world"\nline 2'];
        Object.freeze(params);
        for (const id of ['one', 'two"\\', 'three']) {
            await sendMessage('page', 'token', id, params[0], 'UTILITY', 'notice', id === 'three' ? 'fr_FR' : 'en_US',
                params, undefined, id === 'three' ? { type: 'image', url: 'https://test.invalid/p.jpg' } : undefined);
        }
        const requests = transport.mock.calls.map(call => JSON.parse(call[1].body));
        expect(requests.map(request => request.recipient.id)).toEqual(['one', 'two"\\', 'three']);
        expect(requests[0].message).toEqual(requests[1].message);
        expect(requests[0].message.template.components[0].parameters[0].text).toBe(params[0]);
        expect(requests[2].message.template.language.code).toBe('fr_FR');
        expect(requests[2].message.template.components[0].type).toBe('header');
    });

    it.each([true, false])('preserves Meta is_transient=%s even on HTTP 400', async isTransient => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(createJsonResponse(false, {
            error: { message: 'Provider processing failed', code: 100, is_transient: isTransient }
        }, 400)));
        await expect(sendMessage('page', 'token', 'psid', 'Hello')).rejects.toMatchObject({
            status: 400, code: 100, isTransient
        });
    });

    it.each([
        ['message', () => sendMessage('page', 'token', 'psid', 'Hello')],
        ['utility', () => sendUtilityMessage('page', 'token', 'psid', 'general_msg_v1', 'en_US', 'Hello')],
        ['media', () => sendMessengerMediaAttachment('page', 'token', 'psid', { type: 'image', url: 'https://example.test/image.png' })],
        ['thread control', () => takeThreadControl('token', 'psid')]
    ] as const)('bounds a stalled %s response body after its headers arrive', async (_kind, send) => {
        vi.useFakeTimers();
        const transport = vi.fn().mockResolvedValue({ ok: true, json: () => new Promise(() => {}) });
        vi.stubGlobal('fetch', transport);
        const failure = expect(send()).rejects.toThrow('timed out');
        await vi.advanceTimersByTimeAsync(20_000);
        await failure;
        expect(transport.mock.calls[0][1].signal.aborted).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe('getPageTemplates', () => {
    it('reads every page when the catalog exceeds one thousand templates', async () => {
        const firstPage = Array.from({ length: 1000 }, (_, i) => ({ name: `template_${i}` }));
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(createJsonResponse(true, { data: firstPage, paging: { next: 'https://graph.facebook.com/next' } }))
            .mockResolvedValueOnce(createJsonResponse(true, { data: [{ name: 'last_template' }] }));
        vi.stubGlobal('fetch', fetchMock);
        const templates = await getPageTemplates('page_1', 'token_1');
        expect(templates).toHaveLength(1001);
        expect(templates[1000].name).toBe('last_template');
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('fails on a repeated pagination cursor instead of looping or returning an incomplete list', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(createJsonResponse(true, {
            data: [], paging: { next: 'https://graph.facebook.com/repeated' }
        })));
        await expect(getPageTemplates('page_1', 'token_1')).rejects.toThrow('repeated');
    });

    it('deduplicates overlapping pages while retaining distinct languages and the latest observed status', async () => {
        vi.stubGlobal('fetch', vi.fn()
            .mockResolvedValueOnce(createJsonResponse(true, {
                data: [{ name: 'chat', language: 'en_US', status: 'APPROVED' }],
                paging: { next: 'https://graph.facebook.com/next' }
            }))
            .mockResolvedValueOnce(createJsonResponse(true, {
                data: [{ name: 'chat', language: 'en_US', status: 'REJECTED' }, { name: 'chat', language: 'es_ES', status: 'APPROVED' }]
            })));
        expect(await getPageTemplates('page_1', 'token_1')).toEqual([
            { name: 'chat', language: 'en_US', status: 'REJECTED' },
            { name: 'chat', language: 'es_ES', status: 'APPROVED' }
        ]);
    });

    it('times out a stalled template preflight request', async () => {
        vi.useFakeTimers();
        vi.stubGlobal('fetch', vi.fn((_url, init: RequestInit) => new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        })));

        const assertion = expect(getPageTemplates('page_1', 'token_1')).rejects.toThrow('timed out');
        await vi.runAllTimersAsync();
        await assertion;
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe('sendMessage', () => {
    it('preserves usage and retry feedback from Meta for the adaptive bulk sender', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ message_id: 'accepted' }), {
            headers: { 'x-app-usage': JSON.stringify({ call_count: 85 }) }
        })).mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'Application request limit reached', code: 4 } }), {
            status: 429, headers: { 'retry-after': '120', 'x-app-usage': JSON.stringify({ call_count: 100 }) }
        })));
        expect(await sendMessage('page', 'token', 'psid', 'Hello')).toMatchObject({
            message_id: 'accepted', deliveryFeedback: { usagePercent: 85, scope: 'app' }
        });
        await expect(sendMessage('page', 'token', 'psid', 'Hello')).rejects.toMatchObject({
            code: 4, status: 429, retryAfterMs: 120_000, scope: 'app'
        });
    });
    it('rejects invalid utility parameters before calling Facebook', async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);

        await expect(sendMessage(
            'page_1',
            'token_1',
            'psid_1',
            'Promo #1 💇',
            'UTILITY'
        )).rejects.toThrow('Unsupported utility template parameter');
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('uses default utility template with en_US language', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValue(createJsonResponse(true, { message_id: 'mid.1' }));
        vi.stubGlobal('fetch', fetchMock);

        await sendMessage('page_1', 'token_1', 'psid_1', 'hello', 'UTILITY');

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [requestUrl, requestInit] = fetchMock.mock.calls[0];
        expect(requestUrl).toBe('https://graph.facebook.com/v21.0/me/messages?access_token=token_1');

        const payload = JSON.parse((requestInit as RequestInit).body as string);
        expect(payload.messaging_type).toBe('UTILITY');
        expect(payload.message.template.name).toBe('account_general_notification');
        expect(payload.message.template.language.code).toBe('en_US');
    });

    it('supports custom template and language for utility sends', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValue(createJsonResponse(true, { message_id: 'mid.2' }));
        vi.stubGlobal('fetch', fetchMock);

        await sendMessage(
            'page_1',
            'token_1',
            'psid_1',
            'hola',
            'UTILITY',
            'account_update_notification',
            'es_ES'
        );

        const [, requestInit] = fetchMock.mock.calls[0];
        const payload = JSON.parse((requestInit as RequestInit).body as string);
        expect(payload.message.template.name).toBe('account_update_notification');
        expect(payload.message.template.language.code).toBe('es_ES');
    });

    it('supports utility templates without body parameters', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValue(createJsonResponse(true, { message_id: 'mid.no-params' }));
        vi.stubGlobal('fetch', fetchMock);

        await sendMessage(
            'page_1',
            'token_1',
            'psid_1',
            'ignored',
            'UTILITY',
            'active_chatbot_auto',
            'en_US',
            []
        );

        const [, requestInit] = fetchMock.mock.calls[0];
        const payload = JSON.parse((requestInit as RequestInit).body as string);
        expect(payload.message.template.name).toBe('active_chatbot_auto');
        expect(payload.message.template.language.code).toBe('en_US');
        expect(payload.message.template.components).toBeUndefined();
    });

    it('throws facebook api error message when send fails', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValue(
                createJsonResponse(false, { error: { message: '(#100) Template cannot be found.' } }, 400, 'Bad Request')
            );
        vi.stubGlobal('fetch', fetchMock);

        await expect(
            sendMessage('page_1', 'token_1', 'psid_1', 'hello', 'UTILITY')
        ).rejects.toThrow('(#100) Template cannot be found.');
    });

    it('sends HUMAN_AGENT messages as MESSAGE_TAG payloads', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValue(createJsonResponse(true, { message_id: 'mid.3' }));
        vi.stubGlobal('fetch', fetchMock);

        await sendMessage('page_1', 'token_1', 'psid_1', 'hello', 'HUMAN_AGENT');

        const [, requestInit] = fetchMock.mock.calls[0];
        const payload = JSON.parse((requestInit as RequestInit).body as string);
        expect(payload.messaging_type).toBe('MESSAGE_TAG');
        expect(payload.tag).toBe('HUMAN_AGENT');
        expect(payload.message.text).toBe('hello');
    });

    it('sends RESPONSE button template payload when buttons are provided', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValue(createJsonResponse(true, { message_id: 'mid.response.buttons' }));
        vi.stubGlobal('fetch', fetchMock);

        await sendMessage(
            'page_1',
            'token_1',
            'psid_1',
            'Need help with your booking?',
            'RESPONSE',
            undefined,
            'en_US',
            undefined,
            [
                { type: 'URL', text: 'Book now', url: 'https://example.com/book' },
                { type: 'POSTBACK', text: 'Talk to sales', payload: 'talk_sales' }
            ]
        );

        const [, requestInit] = fetchMock.mock.calls[0];
        const payload = JSON.parse((requestInit as RequestInit).body as string);
        expect(payload.messaging_type).toBe('RESPONSE');
        expect(payload.message.attachment.type).toBe('template');
        expect(payload.message.attachment.payload.template_type).toBe('button');
        expect(payload.message.attachment.payload.text).toBe('Need help with your booking?');
        expect(payload.message.attachment.payload.buttons).toEqual([
            {
                type: 'web_url',
                title: 'Book now',
                url: 'https://example.com/book'
            },
            {
                type: 'postback',
                title: 'Talk to sales',
                payload: 'talk_sales'
            }
        ]);
    });

    it('sends UTILITY message with buttons (buttons are in template, not payload)', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValue(createJsonResponse(true, { message_id: 'mid.btn' }));
        vi.stubGlobal('fetch', fetchMock);

        const buttons = [
            { type: 'URL' as const, text: 'View Details', url: 'https://example.com/details' },
            { type: 'URL' as const, text: 'Contact Us', url: 'https://example.com/contact' }
        ];

        await sendMessage(
            'page_1',
            'token_1',
            'psid_1',
            'Your order is ready',
            'UTILITY',
            'order_notification',
            'en_US',
            ['Your order is ready'],
            buttons
        );

        const [, requestInit] = fetchMock.mock.calls[0];
        const payload = JSON.parse((requestInit as RequestInit).body as string);
        expect(payload.messaging_type).toBe('UTILITY');
        expect(payload.message.template.name).toBe('order_notification');

        const components = payload.message.template.components;
        // Only body component — buttons are static in the template definition
        expect(components).toHaveLength(1);
        expect(components[0].type).toBe('body');
        expect(components[0].parameters[0].text).toBe('Your order is ready');
    });

    it('sends UTILITY template with dynamic image header and body text', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValue(createJsonResponse(true, { message_id: 'mid.media' }));
        vi.stubGlobal('fetch', fetchMock);

        await sendMessage(
            'page_1',
            'token_1',
            'psid_1',
            'Your appointment is confirmed',
            'UTILITY',
            'idle_salon_image_update_v2',
            'en_US',
            ['Your appointment is confirmed'],
            undefined,
            { type: 'image', url: 'https://example.com/updated-photo.jpg' }
        );

        const [, requestInit] = fetchMock.mock.calls[0];
        const payload = JSON.parse((requestInit as RequestInit).body as string);
        expect(payload.messaging_type).toBe('UTILITY');
        expect(payload.message.template.name).toBe('idle_salon_image_update_v2');
        expect(payload.message.template.components).toEqual([
            {
                type: 'header',
                parameters: [
                    {
                        type: 'image',
                        url: 'https://example.com/updated-photo.jpg'
                    }
                ]
            },
            {
                type: 'body',
                parameters: [
                    {
                        type: 'text',
                        text: 'Your appointment is confirmed'
                    }
                ]
            }
        ]);
    });

    it('does not include buttons for HUMAN_AGENT messages', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValue(createJsonResponse(true, { message_id: 'mid.no-btn' }));
        vi.stubGlobal('fetch', fetchMock);

        const buttons = [
            { type: 'URL' as const, text: 'View', url: 'https://example.com' }
        ];

        await sendMessage(
            'page_1',
            'token_1',
            'psid_1',
            'hello',
            'HUMAN_AGENT',
            undefined,
            'en_US',
            undefined,
            buttons
        );

        const [, requestInit] = fetchMock.mock.calls[0];
        const payload = JSON.parse((requestInit as RequestInit).body as string);
        expect(payload.messaging_type).toBe('MESSAGE_TAG');
        expect(payload.tag).toBe('HUMAN_AGENT');
        expect(payload.message.text).toBe('hello');
        // No template or button components for HUMAN_AGENT
        expect(payload.message.template).toBeUndefined();
    });

});

describe('takeThreadControl', () => {
    it('uses the Messenger Handover Protocol endpoint for the recipient', async () => {
        const fetchMock = vi.fn().mockResolvedValue(createJsonResponse(true, { success: true }));
        vi.stubGlobal('fetch', fetchMock);

        await takeThreadControl('page_token', 'psid_1', 'campaign recovery');

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [requestUrl, requestInit] = fetchMock.mock.calls[0];
        expect(requestUrl).toBe('https://graph.facebook.com/v21.0/me/take_thread_control?access_token=page_token');
        expect(JSON.parse((requestInit as RequestInit).body as string)).toEqual({
            recipient: { id: 'psid_1' },
            metadata: 'campaign recovery'
        });
    });
});

describe('sendUtilityMessage validation', () => {
    it('rejects invalid body parameters before calling Facebook', async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);

        await expect(sendUtilityMessage(
            'page_1',
            'token_1',
            'psid_1',
            'idle_salon_image_update_v2',
            'en_US',
            'Promo 20% off'
        )).rejects.toThrow('Unsupported utility template parameter');
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe('sendUtilityMessage', () => {
    it('sends template media header when provided', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValue(createJsonResponse(true, { message_id: 'mid.utility.media', recipient_id: 'psid_1' }));
        vi.stubGlobal('fetch', fetchMock);

        await sendUtilityMessage(
            'page_1',
            'token_1',
            'psid_1',
            'idle_salon_image_update_v2',
            'en_US',
            ['Your appointment moved to 4 PM'],
            { type: 'image', url: 'https://example.com/changed-photo.png' }
        );

        const [requestUrl, requestInit] = fetchMock.mock.calls[0];
        expect(requestUrl).toBe('https://graph.facebook.com/v21.0/page_1/messages?access_token=token_1');

        const payload = JSON.parse((requestInit as RequestInit).body as string);
        expect(payload.message.template.components[0]).toEqual({
            type: 'header',
            parameters: [
                {
                    type: 'image',
                    url: 'https://example.com/changed-photo.png'
                }
            ]
        });
    });
});
