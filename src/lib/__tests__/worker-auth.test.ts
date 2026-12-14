import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash, createHmac } from 'node:crypto';
import { workerAuthorized } from '../worker-auth';

const secret = 'test-only-scheduler-key'.repeat(2);
const path = '/api/cron/messaging-auto-tag?pages=3';
const request = (url: string, headers: Record<string, string>) => new Request('https://example.test' + url, { headers });
afterEach(() => { vi.unstubAllEnvs(); });
describe('worker authentication', () => {
    it('requires a current signature covering both route and batch size', () => {
        vi.stubEnv('CRON_SECRET', secret);
        const key = createHash('sha256').update(secret).digest('hex');
        function headers(age: number) {
            const time = String(Math.floor(Date.now() / 1000) - age);
            return { 'x-tokko-time': time, 'x-tokko-signature': createHmac('sha256', key).update(time + ':' + path).digest('hex') };
        }
        expect(workerAuthorized(request(path, headers(1)))).toBe(true);
        expect(workerAuthorized(request(path, headers(121)))).toBe(false);
        expect(workerAuthorized(request(path, headers(-125)))).toBe(false);
        expect(workerAuthorized(request(path.replace('3', '2'), headers(1)))).toBe(false);
        expect(workerAuthorized(request('/api/cron/campaign-scheduled', headers(1)))).toBe(false);
        expect(workerAuthorized(request(path, {}))).toBe(false);
        expect(workerAuthorized(request(path, { authorization: 'Bearer ' + key }))).toBe(false);
        vi.stubEnv('CRON_SECRET', '');
        expect(workerAuthorized(request(path, headers(0)))).toBe(false);
    });
});
