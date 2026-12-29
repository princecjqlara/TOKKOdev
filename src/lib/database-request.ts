import { AccessError } from './account-security';
import { getSupabaseServerUrl } from './supabase-config';
import { measureWait } from './operation-telemetry';

export const DATABASE_REQUEST_TIMEOUT_MS = 8_000;

// The cross-region RPCs have their own SQL deadlines. Allow a small margin
// for the API response without extending unrelated login or list requests.
export function ownerRequestTimeout(operation: 'claim' | 'checkpoint' | 'inquiry' | 'enqueue') {
    if (process.env.TOKKO_HORIZONTAL_OWNERS !== '1') return DATABASE_REQUEST_TIMEOUT_MS;
    return operation === 'claim' ? 13_500 : operation === 'checkpoint' ? 15_000 : 22_000;
}

class DatabaseTimeoutError extends AccessError {
    readonly code = 'DATABASE_TIMEOUT';
    constructor() { super(503, 'Database service is temporarily unavailable.'); }
}

/** Bound a database operation even when its transport ignores cancellation. */
export async function databaseRequest<T>(request: PromiseLike<T> & {
    abortSignal?: (signal: AbortSignal) => PromiseLike<T>;
}, timeoutMs = DATABASE_REQUEST_TIMEOUT_MS): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const deadline = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                const error = new DatabaseTimeoutError();
                reject(error);
                controller.abort(error);
            }, timeoutMs);
        });
        return await measureWait('database', () => Promise.race([
            request.abortSignal ? request.abortSignal(controller.signal) : request,
            deadline
        ]));
    } finally {
        clearTimeout(timer);
    }
}

/** Log only structured diagnostics; gateway bodies and auth metadata can contain secrets. */
export function databaseErrorDetails(error: unknown, responseStatus?: number) {
    const fields = error && typeof error === 'object' ? error as Record<string, unknown> : {};
    const code = typeof fields.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(fields.code) ? fields.code : null;
    const candidate = responseStatus ?? fields.status;
    const status = typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 100 && candidate <= 599 ? candidate : null;
    let databaseHost: string | null = null;
    try {
        databaseHost = new URL(getSupabaseServerUrl()).hostname;
    } catch { /* Missing or invalid configuration is represented by a null host. */ }

    const message = code === 'DATABASE_TIMEOUT' ? 'Database request timed out.'
        : code === 'PGRST116' ? 'Expected one database record; the lookup returned none or multiple records.'
        : status && status >= 500 ? `Database service is unavailable (HTTP ${status}).`
        : status === 401 || status === 403 ? `Database rejected the server credentials or permissions (HTTP ${status}).`
        : code ? `Database request failed (${code}).`
        : status ? `Database request failed (HTTP ${status}).`
        : 'Database request failed without structured error details.';
    return { error: message, code, status, databaseHost };
}
