import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ db: vi.fn(), compare: vi.fn() }));
vi.mock('../supabase', () => ({ getSupabaseAdmin: mocks.db }));
vi.mock('../account-security', async original => ({ ...await original<typeof import('../account-security')>(), verifyAccountPassword: mocks.compare }));
import { authenticateEmail, getActiveAccount } from '../account-auth';
import { ACCOUNT_REQUEST_TIMEOUT_MS } from '../account-request';
const user = { id: 'member', name: 'Member', email: 'member@example.com', image: null, password_hash: 'stored-hash', is_active: true,
    email_login_enabled: true, email_verified_at: '2026-10-26T00:00:00Z', session_version: 2 };
function database(record: unknown = user, ready = true) {
    const rpc = vi.fn(async (name: string) => ({ data: name === 'tokko_accounts_ready' ? ready : name === 'tokko_take_auth_limit' ? true : record ? [record] : [], error: null }));
    return { rpc, from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: record, error: null }) }) }) }) };
}
beforeEach(() => { vi.clearAllMocks(); mocks.compare.mockResolvedValue(true); });
afterEach(() => { vi.useRealTimers(); });
describe('email account identity and live session validation', () => {
    it('stops a stalled session lookup without granting workspace access', async () => {
        vi.useFakeTimers();
        mocks.db.mockReturnValue({ from: () => ({ select: () => ({ eq: () => ({ maybeSingle: () => new Promise(() => {}) }) }) }) });
        const failure = expect(getActiveAccount('member', 2, 'facebook')).rejects.toMatchObject({ status: 503 });
        await vi.advanceTimersByTimeAsync(ACCOUNT_REQUEST_TIMEOUT_MS);
        await failure;
    });
    it('preserves legacy account access while the additive profile migration is being installed', async () => {
        const select = vi.fn((columns: string) => ({ eq: () => ({ maybeSingle: async () => columns.includes('profile_required')
            ? { data: null, error: { code: '42703', message: 'column users.profile_required does not exist' } }
            : { data: user, error: null } }) }));
        mocks.db.mockReturnValue({ from: () => ({ select }) });
        expect(await getActiveAccount('member', 2, 'facebook')).toBeTruthy();
        expect(select).toHaveBeenCalledTimes(2);
    });
    it('authenticates an activated member without Facebook credentials or password data in its return value', async () => {
        const db = database(); mocks.db.mockReturnValue(db);
        const result = await authenticateEmail({ email: ' Member@Example.com ', password: 'entered-password' }, 'test-ip');
        expect(result).toEqual({ id: 'member', name: 'Member', email: 'member@example.com', image: null, sessionVersion: 2 });
        expect(db.rpc).toHaveBeenCalledWith('tokko_email_login_record', { p_email: 'member@example.com' });
    });
    it.each([null, { ...user, is_active: false }, { ...user, email_verified_at: null }, { ...user, email_login_enabled: false }])('rejects missing, inactive or unverified credentials: %j', async record => {
        mocks.db.mockReturnValue(database(record));
        expect(await authenticateEmail({ email: 'member@example.com', password: 'test-password' })).toBeNull();
        expect(mocks.compare).toHaveBeenCalledTimes(1);
    });
    it('stops a rate-limited login before retrieving the password record', async () => {
        const rpc = vi.fn(async (name: string,args?: {p_limit:number}) => ({
            data: name !== 'tokko_take_auth_limit' || args?.p_limit !== 10, error:null
        }));
        mocks.db.mockReturnValue({rpc});
        await expect(authenticateEmail({email:user.email,password:'example'},'test-ip')).rejects.toMatchObject({status:429});
        expect(rpc.mock.calls.some(([method]) => method === 'tokko_email_login_record')).toBe(false);
        expect(mocks.compare).not.toHaveBeenCalled();
    });
    it('disables email login before database finalization', async () => {
        mocks.db.mockReturnValue(database(user, false));
        await expect(authenticateEmail({ email: 'member@example.com', password: 'test-password' })).rejects.toMatchObject({ status: 503 });
        expect(mocks.compare).not.toHaveBeenCalled();
    });
    it('invalidates already signed-in sessions after password reset or account deactivation', async () => {
        mocks.db.mockReturnValue(database());
        expect(await getActiveAccount('member', 1, 'credentials')).toBeNull();
        expect(await getActiveAccount('member', 2, 'credentials')).toBeTruthy();
        mocks.db.mockReturnValue(database({ ...user, is_active: false }));
        expect(await getActiveAccount('member', 2, 'facebook')).toBeNull();
    });
    it('reports readiness service failures without treating an active email account as revoked', async () => {
        const db = database();
        mocks.db.mockReturnValue(db);
        db.rpc.mockResolvedValueOnce({ data: null, error: { code: '08000', message: 'Connection failed' } } as any);
        await expect(getActiveAccount('member', 2, 'credentials')).rejects.toMatchObject({ status: 503 });
        mocks.db.mockReturnValue(database(user, false));
        await expect(getActiveAccount('member', 2, 'credentials')).rejects.toMatchObject({ status: 503 });
    });
    it('rejects expired accounts on login and on subsequent requests from existing sessions', async () => {
        mocks.db.mockReturnValue(database({ ...user, expires_at: new Date(Date.now() - 1000).toISOString() }));
        expect(await authenticateEmail({ email: user.email, password: 'test-password' })).toBeNull();
        expect(await getActiveAccount('member', 2, 'credentials')).toBeNull();
        expect(await getActiveAccount('member', 2, 'facebook')).toBeNull();
    });
    it.each([null, new Date(Date.now() + 86400_000).toISOString()])('allows unlimited or renewed accounts with expiry %s', async expires_at => {
        mocks.db.mockReturnValue(database({ ...user, expires_at }));
        expect(await authenticateEmail({ email: user.email, password: 'test-password' })).toBeTruthy();
        expect(await getActiveAccount('member', 2, 'credentials')).toBeTruthy();
    });
    it('keeps existing Facebook login working before the optional expiry column is installed', async () => {
        const select = vi.fn((columns: string) => ({ eq: () => ({ maybeSingle: async () => columns.includes('expires_at')
            ? { data: null, error: { code: '42703', message: 'column users.expires_at does not exist' } }
            : { data: user, error: null } }) }));
        mocks.db.mockReturnValue({ from: () => ({ select }) });
        expect(await getActiveAccount('member', 2, 'facebook')).toBeTruthy();
        expect(select).toHaveBeenCalledTimes(2);
        expect(await getActiveAccount('member', 1, 'facebook')).toBeNull();
    });
    it.each([{ code: '08000', message: 'Connection failed' }, { code: '42703', message: 'column users.session_version does not exist' }])('denies unrelated database errors without a compatibility retry: %j', async error => {
        const select = vi.fn(() => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error }) }) }));
        mocks.db.mockReturnValue({ from: () => ({ select }) });
        await expect(getActiveAccount('member', 2, 'facebook')).rejects.toMatchObject({ status: 503 });
        expect(select).toHaveBeenCalledTimes(1);
    });
});
