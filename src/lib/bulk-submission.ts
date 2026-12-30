import { createHash, randomUUID } from 'node:crypto';
import { AccessError } from './account-security';
import { databaseRequest } from './database-request';
import { parseCampaignMessageParts } from './campaign-message-sequence';
import type { getSupabaseAdmin } from './supabase';

type Selection = {
    contacts?: string[];
    excluded?: string[];
    includeTags?: string[];
    excludeTags?: string[];
    search?: string | null;
    from?: string | null;
    to?: string | null;
    dateMode?: string;
    offset?: number;
    limit?: number | null;
};
type Submission = {
    page: string;
    message: string;
    template?: string | null;
    language?: string | null;
    media?: unknown;
    headers?: unknown[] | null;
    selection: Selection;
    schedule?: unknown;
};

function ids(values?: string[]) {
    return Array.from(new Set((values ?? []).map(id => id.trim().toLowerCase()))).sort();
}

export function submissionFingerprint(input: Submission) {
    const s = input.selection;
    const audience = s.contacts ? ['specific', ids(s.contacts)] : [
        'all', ids(s.excluded), ids(s.includeTags), ids(s.excludeTags), s.search?.trim() || null,
        s.from || null, s.to || null, s.dateMode || 'include', s.offset || 0, s.limit ?? null
    ];
    const parts = parseCampaignMessageParts(input.message).map((part, index) => {
        const template = part.templateName || input.template || null;
        return [part.text.trim(), template, template ? (part.templateLanguage || input.language || 'en_US').replace('-', '_') : null,
            input.headers?.[index] || input.media || null];
    });
    // Campaign names include the current time. Neither they nor the tab,
    // operator, or unavailable-recipient confirmation change the send intent.
    return createHash('sha256').update(JSON.stringify([
        input.page.toLowerCase(), parts, audience, input.schedule ?? null
    ])).digest('hex');
}

export class DuplicateSubmission extends AccessError {
    constructor() {
        super(409, 'This Page already received the same message and audience in the last 10 minutes. Check Campaigns before trying again. No second campaign was created.');
    }
}

export async function reserveBulkSubmission(db: ReturnType<typeof getSupabaseAdmin>, input: Submission) {
    if (process.env.TOKKO_HORIZONTAL_OWNERS !== '1') return async () => {};
    const fingerprint = submissionFingerprint(input);
    const token = randomUUID();
    const change = async (release: boolean) => {
        const result = await databaseRequest(db.rpc('tokko_reserve_bulk_submission', {
            p_fingerprint: fingerprint, p_token: token, p_release: release
        }));
        if (!release && !result.error && result.data === false) throw new DuplicateSubmission();
        if (result.error || result.data !== true) {
            throw new AccessError(503, 'Could not verify duplicate protection. Check Campaigns before retrying.');
        }
    };
    await change(false);
    return () => change(true);
}
