import { createClient } from '@supabase/supabase-js';
import { NextRequest } from 'next/server';
import { expect, it, vi } from 'vitest';
import { GET } from './route';

const { getSupabaseAdmin } = vi.hoisted(() => ({ getSupabaseAdmin: vi.fn() }));
vi.mock('@/lib/supabase', () => ({ getSupabaseAdmin }));

it('filters for due claimable recipients before filling the three campaign slots', async () => {
    const requests: URL[] = [];
    getSupabaseAdmin.mockReturnValue(createClient('https://example.test', 'test', {
        global: { fetch: async (input) => {
            requests.push(new URL(String(input)));
            return Response.json([]);
        } }
    }));
    const response = await GET(new NextRequest('http://localhost/api/cron/campaign-loop'));
    expect(response.status).toBe(200);
    expect(requests).toHaveLength(1);
    const params = requests[0].searchParams;
    expect(params.get('select')).toContain('due:campaign_recipients!inner(contact_id)');
    expect(params.get('is_loop')).toBe('eq.true');
    expect(params.get('loop_status')).toBe('eq.active');
    const [lease, schedule] = params.getAll('due.or');
    const staleBefore = lease?.match(/^\(status\.eq\.pending,and\(status\.eq\.processing,claimed_at\.lt\.(.+)\)\)$/)?.[1];
    const dueAt = schedule?.match(/^\(scheduled_at\.lte\.(.+),next_scheduled_at\.lte\.\1\)$/)?.[1];
    expect(Date.parse(dueAt || '') - Date.parse(staleBefore || '')).toBe(600_000);
    expect(params.get('due.limit')).toBe('1');
    expect(params.get('order')).toBe('last_run_at.asc.nullsfirst,id.asc');
    expect(params.get('limit')).toBe('3');
});
