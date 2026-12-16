import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccessError } from '@/lib/account-security';
const mocks=vi.hoisted(()=>({require:vi.fn(),rpc:vi.fn(),rate:vi.fn()}));
vi.mock('@/lib/require-system-admin',()=>({requireSystemAdmin:mocks.require}));
vi.mock('@/lib/account-auth',()=>({takeAccountRateLimit:mocks.rate}));
vi.mock('@/lib/supabase',()=>({getSupabaseAdmin:()=>({rpc:mocks.rpc})}));
import { GET } from './route';
beforeEach(()=>{vi.clearAllMocks();vi.stubEnv('TOKKO_SHARDS','');});
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();});
describe('database status',()=>{
    it('checks system administrator access before any reads',async()=>{
        mocks.require.mockRejectedValueOnce(new AccessError(403,'Forbidden'));
        expect((await GET()).status).toBe(403);
        expect(mocks.rpc).not.toHaveBeenCalled();
    });
    it('works before any migration is installed',async()=>{
        mocks.rpc.mockResolvedValue({error:{code:'PGRST202'}});
        const response=await GET();
        expect(response.headers.get('Cache-Control')).toContain('no-store');
        expect(await response.json()).toMatchObject({installed:false,registered:0,nodes:[{id:'primary'}]});
    });
    it('redacts the backend configuration and upstream error',async()=>{
        const secret='sb_secret_'+'z'.repeat(30);
        const project='b'.repeat(20);
        vi.stubEnv('TOKKO_SHARDS',JSON.stringify([{id:'east',project,state:'active',limitMB:400,key:secret}]));
        vi.stubGlobal('fetch',vi.fn().mockRejectedValue(Error(secret)));
        mocks.rpc.mockResolvedValue({data:{registered:1,usedBytes:9000,moved:12}});
        const response=await GET();
        const text=await response.text();
        expect(text).not.toContain(secret);
        expect(text).not.toContain(project);
        expect(JSON.parse(text).nodes[1]).toMatchObject({id:'east',healthy:false});
    });
});
