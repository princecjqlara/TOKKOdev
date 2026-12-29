import {afterEach, describe, expect, it, vi} from 'vitest';
import {assertContactsOnPage} from '../page-access';
import {enqueueHorizontalRecipients} from '../shards/recipient-write';
import {ownerRequestTimeout} from '../database-request';

afterEach(() => vi.unstubAllEnvs());

describe('horizontal bulk selection', () => {
    it('bounds validation, rejects a changed Page and never falls back to direct tables', async () => {
        vi.stubEnv('TOKKO_HORIZONTAL_OWNERS','1');
        const rpc = vi.fn().mockResolvedValueOnce({data:true}).mockResolvedValueOnce({data:false});
        const ids = Array.from({length:10001}, (_,i) => String(i));
        await expect(assertContactsOnPage({rpc} as never, 'page', [...ids, ids[0]])).rejects.toMatchObject({status:403});
        expect(rpc.mock.calls.map(([name,args]) => [name,args.p_page,args.p_ids.length])).toEqual([
            ['tokko_horizontal_selection','page',10000],['tokko_horizontal_selection','page',1]
        ]);
    });
    it('fails closed on incomplete owner acknowledgement without a blind retry', async () => {
        vi.stubEnv('TOKKO_HORIZONTAL_OWNERS','1');
        const rpc = vi.fn().mockResolvedValueOnce({data:5000}).mockResolvedValueOnce({data:0});
        const rows = Array.from({length:5001}, (_,i) => ({campaign_id:'c',contact_id:String(i),status:'pending'}));
        await expect(enqueueHorizontalRecipients({rpc} as never,rows)).rejects.toMatchObject({status:503});
        expect(rpc.mock.calls.map(([,args]) => args.p_rows.length)).toEqual([5000,1]);
    });
    it('limits extra time to the horizontal path', () => {
        vi.stubEnv('TOKKO_HORIZONTAL_OWNERS','0');
        expect(ownerRequestTimeout('inquiry')).toBe(8000);
        vi.stubEnv('TOKKO_HORIZONTAL_OWNERS','1');
        expect(ownerRequestTimeout('inquiry')).toBeGreaterThan(20000);
        expect(ownerRequestTimeout('claim')+ownerRequestTimeout('checkpoint')).toBeLessThan(30000);
    });
});
