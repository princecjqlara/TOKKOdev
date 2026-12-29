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
    it('keeps capacity measurements and omits the retired split-profile state in horizontal mode',async()=>{
        vi.stubEnv('TOKKO_HORIZONTAL_OWNERS','1');
        vi.stubEnv('TOKKO_SHARDS',JSON.stringify([{id:'db2',project:'b'.repeat(20),state:'active',limitMB:400,key:'sb_secret_'+'z'.repeat(30)}]));
        vi.stubGlobal('fetch',vi.fn().mockResolvedValue(Response.json({version:1,usedBytes:5000})));
        mocks.rpc.mockResolvedValue({data:{registered:0,usedBytes:9000,moved:12,mode:'disabled'}});
        const response=await GET();
        expect(await response.json()).toEqual({horizontal:true,nodes:[
            expect.objectContaining({id:'primary',usedBytes:9000,connected:true}),
            expect.objectContaining({id:'db2',usedBytes:5000,connected:true})
        ]});
    });
    it('reports actual scheduler state separately from routing and redacts transfer details',async()=>{
        vi.stubEnv('TOKKO_HORIZONTAL_OWNERS','1');
        const checkedAt=new Date(Date.now()-6*3600000).toISOString();
        const balance={primary:2048,db2:2048,scheduled:false,enabled:true,pending:true};
        mocks.rpc.mockResolvedValueOnce({data:{usedBytes:6000}}).mockResolvedValueOnce({
            data:{checkedAt,flags:0,balance:{...balance,ticket:'private',outcome:'untrusted'}}
        });
        const result=await (await GET()).json();
        expect(result.monitor).toEqual({checkedAt,flags:0,overdue:true,recommendation:null,
            automation:{...balance,outcome:null}});
    });
    it('only returns validated operational counters and states', async()=>{
        vi.stubEnv('TOKKO_HORIZONTAL_OWNERS','1');
        mocks.rpc.mockResolvedValueOnce({data:{usedBytes:6000}}).mockResolvedValueOnce({
            data:{checkedAt:new Date().toISOString(),flags:0,operations:{
                monitoring:true,primaryContacts:42,db2Contacts:-2,maintenance:'failed',duration:16,
                scheduler:'private',error:'private',backup:'private',primaryRecipients:0
            }}
        });
        const result=await (await GET()).json();
        expect(result.monitor.operations).toMatchObject({monitoring:true,primaryContacts:42,db2Contacts:null,
            maintenance:'failed',duration:16,scheduler:'unknown',backup:null,primaryRecipients:0});
        expect(JSON.stringify(result)).not.toContain('private');
    });
    it('does not infer balancing from a successful legacy capacity check',async()=>{
        vi.stubEnv('TOKKO_HORIZONTAL_OWNERS','1');
        mocks.rpc.mockResolvedValueOnce({data:{usedBytes:6000}}).mockResolvedValueOnce({
            data:{checkedAt:new Date().toISOString(),flags:0}
        });
        const {monitor}=await (await GET()).json();
        expect(monitor.overdue).toBe(false);
        expect(monitor.automation).toBeUndefined();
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
