import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

// A short-lived signature keeps reusable credentials out of the HTTP queue.
export function workerAuthorized(request: Request): boolean {
    const secret = process.env.CRON_SECRET;
    if (!secret || secret.length < 32 || request.method !== 'GET') return false;
    const key = createHash('sha256').update(secret).digest();
    const auth = request.headers.get('authorization');
    if (auth?.startsWith('Bearer ')) {
        return timingSafeEqual(key, createHash('sha256').update(auth.slice(7)).digest());
    }
    const timestamp = request.headers.get('x-tokko-time') || '';
    const signature = request.headers.get('x-tokko-signature') || '';
    if (!/^\d{10}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 120
        || !/^[a-f0-9]{64}$/.test(signature)) return false;
    const url = new URL(request.url);
    const expected = createHmac('sha256', key.toString('hex'))
        .update(timestamp + ':' + url.pathname + url.search).digest();
    return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}
