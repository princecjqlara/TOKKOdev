import { requestWithTimeout } from './request-timeout';

/** Bound a read, including its body, without retrying any write or send. */
export function readJson<T>(url: string, message: string, parentSignal?: AbortSignal, timeoutMs = 12_000): Promise<T> {
    return requestWithTimeout(async signal => {
        const response = await fetch(url, { signal });
        if (!response.ok) throw new Error(message);
        return response.json() as Promise<T>;
    }, timeoutMs, message, parentSignal);
}
