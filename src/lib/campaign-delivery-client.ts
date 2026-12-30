import { requestWithTimeout } from './request-timeout';

export type CampaignDeliveryResponse = {
    success?: boolean;
    partial?: boolean;
    paused?: boolean;
    cancelled?: boolean;
    queued?: boolean;
    retryable?: boolean;
    sent?: number;
    failed?: number;
    remaining?: number;
    processed?: number;
    nextAttemptAt?: string | null;
    message?: string;
};

export const CAMPAIGN_DELIVERY_REQUEST_TIMEOUT_MS = 90_000;
const RETRY_DELAY_MS = 2_000;
const MAX_RETRY_DELAY_MS = 60_000;
const PROGRESS_INTERVAL_MS = 5_000;

// A browser send can stay open for a whole worker slice. While waiting, only
// read committed totals. A free lease (204) here must never start another POST.
function watchInFlight(campaignId: string, signal: AbortSignal, report: (data: CampaignDeliveryResponse) => void) {
    const controller = new AbortController();
    const stop = () => {
        clearInterval(timer);
        controller.abort();
        signal.removeEventListener('abort', stop);
    };
    let reading = false;
    const timer = setInterval(async () => {
        if (reading || controller.signal.aborted || document.hidden) return;
        reading = true;
        try {
            const response = await fetch(`/api/campaigns/${campaignId}/progress`, {
                signal: controller.signal, cache: 'no-store'
            });
            if (response.status !== 200) return;
            const data = await response.json();
            if (!controller.signal.aborted && data?.success === true && Number.isFinite(data.sent) &&
                Number.isFinite(data.failed) && Number.isFinite(data.remaining)) {
                report({ sent: data.sent, failed: data.failed, remaining: data.remaining });
            }
        } catch { /* The pending delivery request owns recovery and final status. */ }
        finally { reading = false; }
    }, PROGRESS_INTERVAL_MS);
    signal.addEventListener('abort', stop, { once: true });
    return stop;
}

export function formatCampaignRetry(progress: CampaignDeliveryResponse): string {
    if (!progress.retryable) return '';
    const retryAt = Date.parse(progress.nextAttemptAt || '');
    return retryAt > Date.now()
        ? ` Automatic retry after ${new Date(retryAt).toLocaleTimeString()}.`
        : ' Retrying automatically.';
}

/** Keep driving the saved queue through temporary failures and Page cooldowns. */
export async function runCampaignDelivery(
    campaignId: string,
    options: {
        payload?: Record<string, unknown>;
        initial?: CampaignDeliveryResponse;
        expectedUpdatedAt?: string;
        signal?: AbortSignal;
        onProgress?: (progress: CampaignDeliveryResponse) => void;
    } = {}
): Promise<CampaignDeliveryResponse> {
    let progress: CampaignDeliveryResponse = { ...options.initial };
    let backgroundOnly = options.initial?.queued === true;
    let checkProgress = false;
    let failures = 0;
    let emptyClaims = 0;
    const savedRetryAt = Date.parse(progress.nextAttemptAt || '');
    let delayMs = backgroundOnly && savedRetryAt > Date.now() ? savedRetryAt - Date.now() : 0;
    if (delayMs > 0) options.onProgress?.({ ...progress, retryable: true });
    const abortError = () => options.signal?.reason || new DOMException('Campaign delivery stopped.', 'AbortError');

    for (;;) {
        if (options.signal?.aborted) throw abortError();
        if (delayMs > 0) await new Promise<void>((resolve, reject) => {
            const cleanup = () => { clearTimeout(timer); options.signal?.removeEventListener('abort', cancel); };
            const cancel = () => { cleanup(); reject(abortError()); };
            const timer = setTimeout(() => { cleanup(); resolve(); }, delayMs);
            options.signal?.addEventListener('abort', cancel, { once: true });
            if (options.signal?.aborted) cancel();
        });
        // After handoff the scheduler owns delivery while this tab is hidden.
        if (backgroundOnly && typeof document !== 'undefined' && document.hidden) {
            await new Promise<void>((resolve, reject) => {
                const cleanup = () => {
                    document.removeEventListener('visibilitychange', resume);
                    options.signal?.removeEventListener('abort', cancel);
                };
                const resume = () => { if (!document.hidden) { cleanup(); resolve(); } };
                const cancel = () => { cleanup(); reject(abortError()); };
                document.addEventListener('visibilitychange', resume);
                options.signal?.addEventListener('abort', cancel, { once: true });
                if (options.signal?.aborted) cancel();
                else resume();
            });
        }
        if (options.signal?.aborted) throw abortError();
        try {
            const { response, data } = await requestWithTimeout(async signal => {
                const snapshot = checkProgress
                    ? await fetch(`/api/campaigns/${campaignId}/progress`, { signal, cache: 'no-store' }) : null;
                const readOnly = snapshot && snapshot.status !== 204;
                const stop = !readOnly && options.onProgress && typeof document !== 'undefined'
                    ? watchInFlight(campaignId, signal, totals => {
                        progress = { ...progress, ...totals };
                        options.onProgress?.(totals);
                    }) : undefined;
                try {
                    const response = readOnly ? snapshot : await fetch(`/api/campaigns/${campaignId}/send`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        signal,
                        body: JSON.stringify({
                            ...options.payload,
                            backgroundOnly,
                            expectedUpdatedAt: options.expectedUpdatedAt
                        })
                    });
                    // Gateway timeouts can have an HTML body.
                    const data = await response.json().catch(() => null) as CampaignDeliveryResponse | null;
                    return { response, data };
                } finally { stop?.(); }
            }, CAMPAIGN_DELIVERY_REQUEST_TIMEOUT_MS, 'Campaign delivery request timed out.', options.signal);

            if (data?.queued === true || data?.partial === true) backgroundOnly = true;
            if (data?.processed || (data?.sent !== undefined && data.sent !== progress.sent) ||
                (data?.failed !== undefined && data.failed !== progress.failed)) emptyClaims = 0;
            checkProgress = response.ok && data?.success === true && data.queued === true;
            const temporary = data?.retryable !== false && (data?.retryable === true || response.status === 408 ||
                response.status === 429 || response.status >= 500 || response.ok && typeof data?.success !== 'boolean');
            if (!temporary && (!response.ok || !data || typeof data !== 'object' || typeof data.success !== 'boolean')) {
                throw Object.assign(new Error(data?.message || `Campaign delivery failed (HTTP ${response.status}).`), { permanent: true });
            }
            if (!temporary && data?.success === false && !data.paused && !data.cancelled && !data.queued) {
                throw Object.assign(new Error(data.message || 'Campaign delivery failed.'), { permanent: true });
            }

            if (data && typeof data === 'object') progress = {
                ...progress, partial: false, paused: false, cancelled: false,
                queued: false, retryable: false, nextAttemptAt: null, ...data
            };
            if (!temporary && !data?.queued && (progress.cancelled || progress.paused || progress.partial !== true || data?.remaining === 0)) {
                // A final result must not inherit retry/partial flags from an
                // earlier slice whose response did not include terminal fields.
                progress = { ...progress, partial: false, queued: false, retryable: false };
                if (!progress.paused && !progress.cancelled) progress.remaining = data?.remaining ?? 0;
                options.onProgress?.(progress);
                return progress;
            }

            if (response.ok && data?.success === true && data.queued) {
                // A healthy worker owns the Page. Waiting for it is ordinary
                // coordination, not a sequence of service failures.
                failures = 0;
                const retryAt = Date.parse(data.nextAttemptAt || '');
                delayMs = Number.isFinite(retryAt) ? Math.max(RETRY_DELAY_MS, retryAt - Date.now()) : PROGRESS_INTERVAL_MS;
                progress = { ...progress, retryable: delayMs > PROGRESS_INTERVAL_MS };
            } else if (temporary || data?.queued) {
                failures++;
                delayMs = Math.min(MAX_RETRY_DELAY_MS, RETRY_DELAY_MS * 2 ** Math.min(failures - 1, 5));
                const retryAt = Date.parse(data?.nextAttemptAt || '');
                if (Number.isFinite(retryAt)) delayMs = Math.max(delayMs, retryAt - Date.now());
                progress = { ...progress, retryable: true, message: data?.message || 'Delivery is temporarily unavailable. Retrying automatically.' };
            } else {
                backgroundOnly = true;
                failures = 0;
                // A held tail can remain unchanged indefinitely. Probe the
                // lease before each retry and back off only empty claims.
                checkProgress = data?.processed === 0;
                delayMs = checkProgress
                    ? Math.min(MAX_RETRY_DELAY_MS, RETRY_DELAY_MS * 2 ** Math.min(emptyClaims++, 5))
                    : 0;
                progress = { ...progress, queued: false, retryable: false, paused: false };
            }
            options.onProgress?.(progress);
        } catch (error) {
            if (options.signal?.aborted) throw abortError();
            if ((error as { permanent?: boolean })?.permanent) throw error;
            failures++;
            delayMs = Math.min(MAX_RETRY_DELAY_MS, RETRY_DELAY_MS * 2 ** Math.min(failures - 1, 5));
            options.onProgress?.({ ...progress, retryable: true, message: 'Connection interrupted. Resuming automatically.' });
        }
    }
}
