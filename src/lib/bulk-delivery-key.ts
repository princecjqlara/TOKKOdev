import { createHash } from 'node:crypto';
import type { CampaignMessagePart } from './campaign-message-sequence';

type Header = { type: string; url: string };
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Use the actual Messenger destination and rendered content. Audience filters,
// contact UUIDs, campaign names and worker revisions do not change a delivery.
export function bulkMessageContent(parts: CampaignMessagePart[],
    template?: string | null, language?: string | null, media?: Header,
    headers?: (Header | null | undefined)[]) {
    return parts.map((part, index) => {
        const name = part.templateName || template;
        const header = name && (headers?.[index] || media);
        return JSON.stringify([part.text.trim(), name || null,
            name ? (part.templateLanguage || language || 'en_US').replace('-', '_') : null,
            header ? [header.type, header.url] : null]);
    });
}

export function bulkDeliveryKey(page: string, psid: string, ...parts: Parameters<typeof bulkMessageContent>) {
    const recipient = digest([page, psid.trim()]);
    const content = bulkMessageContent(...parts);
    return { recipient, message: digest([recipient, content]) };
}
