import { describe, expect, it } from 'vitest';
import { compareHealthSnapshots, validateUsageAuditTarget } from '../../../scripts/audit-database-usage.mjs';

const original = 'pnhzpeyzpwsmwcuafgpw';
const replacement = 'vhtbmdizugnxkgocmruq';
const settings = (project = original) => ({
    NEXT_PUBLIC_SUPABASE_URL: `https://${project}.supabase.co`,
    DATABASE_POOLER_URL_6543: `postgresql://postgres.${project}:test-password@aws-0-region.pooler.supabase.com:6543/postgres`
});

describe('hourly database growth', () => {
    it('compares matching schema and table names only and keeps negative changes', () => {
        const row = (schemaname: string, total_bytes: number, live_tuple_estimate: number) =>
            ({ schemaname, relname: 'events', total_bytes, live_tuple_estimate });
        const current = { captured_at: 'later', database_bytes: '400', pending_recipient_count: '8',
            largest_relations: [row('public', 120, 11), row('private', 200, 4), row('new', 100, 1)] };
        const previous = { captured_at: 'earlier', database_bytes: '410', pending_recipient_count: '13',
            largest_relations: [row('private', 180, 4), row('public', 150, 10)] };
        expect(compareHealthSnapshots([current])).toBeNull();
        expect(compareHealthSnapshots([current, previous])).toEqual({
            from: 'earlier', to: 'later', databaseBytesChange: -10, pendingRecipientsChange: -5,
            matchedTables: [
                { table: 'private.events', bytesChange: 20, estimatedRowsChange: 0 },
                { table: 'public.events', bytesChange: -30, estimatedRowsChange: 1 }
            ]
        });
    });
});

describe('database usage audit project guard', () => {
    it('accepts matching API and SQL targets and requires the intended project explicitly', () => {
        expect(validateUsageAuditTarget(settings(), original).project).toBe(original);
        expect(() => validateUsageAuditTarget(settings(), undefined)).toThrow('--expected-project');
    });
    it('refuses replacement project settings when inspecting the live original project', () => {
        expect(() => validateUsageAuditTarget(settings(replacement), original)).toThrow('No database queries were run');
    });
    it('rejects cross-project pooler settings, arbitrary hosts, and non-PostgreSQL URLs', () => {
        for (const connection of [settings(replacement).DATABASE_POOLER_URL_6543,
            `postgresql://postgres.${original}:test-password@unrelated.example:6543/postgres`,
            `https://db.${original}.supabase.co/postgres`]) {
            expect(() => validateUsageAuditTarget({ ...settings(), DATABASE_POOLER_URL_6543: connection }, original)).toThrow('No database queries were run');
        }
    });
});
