import { requestWithTimeout } from './request-timeout';

/** Bound a read, including its body, without retrying any write or send. */
export function readJson<T>(url: string, message: string, parentSignal?: AbortSignal): Promise<T> {
    return requestWithTimeout(async signal => {
        const response = await fetch(url, { signal });
        if (!response.ok) throw new Error(message);
        return response.json() as Promise<T>;
    }, 12_000, message, parentSignal);
}
