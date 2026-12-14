vi.mock('@/lib/worker-auth', () => ({ workerAuthorized: () => true }));
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ followUps: vi.fn(), importContacts: vi.fn(), scan: vi.fn(), campaigns: vi.fn() }));
vi.mock('@/lib/supabase', () => ({ getSupabaseAdmin: () => 'db' }));
vi.mock('@/lib/workflow-automations', () => ({ processDueFollowUpAutomationSteps: mocks.followUps }));
vi.mock('@/lib/contact-import', () => ({ processContactImport: mocks.importContacts }));
vi.mock('@/lib/messaging-auto-tag-worker', () => ({ processOneMessagingAutoTagPage: mocks.scan }));
vi.mock('@/lib/campaign-worker', () => ({ processCampaignQueue: mocks.campaigns }));
import { GET } from './route';

describe('follow-up scheduler', () => {
    beforeEach(() => { vi.clearAllMocks(); });
    it('reports only the due follow-up batch', async () => {
        mocks.followUps.mockResolvedValueOnce({ checked: 3, sent: 2, errors: 1 });
        const response = await GET(new Request('http://localhost/api/cron/follow-up-automations'));
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ success: true, checked: 3, sent: 2, errors: 1 });
        expect(mocks.followUps).toHaveBeenCalledWith({ supabase: 'db', limit: 10 });
        expect(mocks.importContacts).not.toHaveBeenCalled();
        expect(mocks.scan).not.toHaveBeenCalled();
        expect(mocks.campaigns).not.toHaveBeenCalled();
    });
    it('reports a failed lookup without exposing database details', async () => {
        mocks.followUps.mockRejectedValueOnce(new Error('private detail'));
        const response = await GET(new Request('http://localhost/api/cron/follow-up-automations'));
        expect(response.status).toBe(500);
        expect(await response.text()).not.toContain('private detail');
    });
});
