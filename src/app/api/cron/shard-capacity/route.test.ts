import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, createHmac } from 'node:crypto';
const {rpc}=vi.hoisted(()=>({rpc:vi.fn()}));
vi.mock('@/lib/supabase',()=>({getSupabaseAdmin:()=>({rpc})}));
import { GET } from './route';

const secret='capacity-worker-fixture'.repeat(2);
const check='bfe5962b-1f3b-47d6-b872-f0c06b684672';
function signed(id=check) {
    const path='/api/cron/shard-capacity?check='+id;
    const time=String(Math.floor(Date.now()/1000));
    const key=createHash('sha256').update(secret).digest('hex');
    const signature=createHmac('sha256',key).update(time+':'+path).digest('hex');
    return new Request('https://example.test'+path,{headers:{'x-tokko-time':time,'x-tokko-signature':signature}});
}
beforeEach(()=>{vi.stubEnv('CRON_SECRET',secret);vi.stubEnv('TOKKO_HORIZONTAL_OWNERS','1');rpc.mockReset();});
afterEach(()=>vi.unstubAllEnvs());
describe('capacity alert',()=>{
    it('rejects tampering, invalid IDs and disabled routing before querying',async()=>{
        const r=signed();
        expect((await GET(new Request(r.url+'a',{headers:r.headers}))).status).toBe(401);
        expect((await GET(signed('bad'))).status).toBe(400);
        vi.stubEnv('TOKKO_HORIZONTAL_OWNERS','0');
        expect((await GET(signed())).status).toBe(503);
        expect(rpc).not.toHaveBeenCalled();
    });
    it('reviews the signed incident once without dispatching other work',async()=>{
        rpc.mockResolvedValueOnce({data:true}).mockResolvedValueOnce({data:false});
        expect((await GET(signed())).status).toBe(204);
        expect((await GET(signed())).status).toBe(200);
        expect(rpc.mock.calls).toEqual(Array(2).fill(['tokko_review_capacity',{p_check:check}]));
    });
    it('keeps errors private and retryable',async()=>{
        rpc.mockResolvedValue({error:{message:'private'}});
        const result=await GET(signed());
        expect(result.status).toBe(503);
        expect(await result.text()).toBe('');
    });
});
