import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { unstable_doesMiddlewareMatch } from 'next/experimental/testing/server';
import { config, proxy } from './proxy';
afterEach(() => { vi.unstubAllEnvs(); });
describe('API origins and worker routing', () => {
    it('fences worker and regular routes during maintenance', () => {
        const matches = (url: string) => unstable_doesMiddlewareMatch({ config, nextConfig: {}, url });
        expect(matches('/api/cron/sync')).toBe(true);
        vi.stubEnv('NODE_ENV','production');
        for (const url of ['/api/cron/sync','/api/facebook/webhook','/api/contacts']) {
            expect(proxy(new NextRequest('https://tokko.example'+url,{method:'POST'})).status).toBe(503);
        }
        expect(matches('/api/cron-settings')).toBe(true);
        expect(matches('/api/tags')).toBe(true);
    });
    it('denies foreign-origin Page mutations and preserves OAuth/webhook entry points', () => {
        vi.stubEnv('NEXTAUTH_URL', 'https://tokko.example');
        expect(proxy(new NextRequest('https://tokko.example/api/tags', { method: 'POST', headers: { origin: 'https://foreign.example' } })).status).toBe(403);
        expect(proxy(new NextRequest('https://tokko.example/api/cron-settings', { method: 'POST', headers: { origin: 'https://foreign.example' } })).status).toBe(403);
        expect(proxy(new NextRequest('https://tokko.example/api/tags', { method: 'POST', headers: { origin: 'https://tokko.example' } })).headers.get('x-middleware-next')).toBe('1');
        expect(proxy(new NextRequest('https://tokko.example/api/facebook/webhook', { method: 'POST' })).headers.get('x-middleware-next')).toBe('1');
        expect(proxy(new NextRequest('https://tokko.example/api/auth/callback/facebook')).headers.get('x-middleware-next')).toBe('1');
    });
});
