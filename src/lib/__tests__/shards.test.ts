import { describe, expect, it, vi, afterEach } from 'vitest';
import { configuration, placementKey, winner, bucket, destination } from '../shards/placement.mjs';
import { resolveRows, pointer, shardRpc } from '../shards/transport.mjs';
import { readShardDetails } from '../shards/read';
import { indexedContacts } from '../shards/contacts';
import { searchDirectory } from '../shards/search.mjs';

const primary = 'a'.repeat(20);
const sample = {id:'east',project:'b'.repeat(20),key:'sb_secret_'+'z'.repeat(30),limitMB:500,state:'active'};
const one = { ...sample,id:'primary',healthy:true,usedMB:300 };
const two = { ...sample,healthy:true,usedMB:200 };
const three = { ...two,id:'west',project:'c'.repeat(20) };
const t = 'd'.repeat(22);
const ref = pointer('east',t,'hours',[]);
const item = { token:t,contact_id:'c',page_id:'p',campaign_id:null,body:[{hour:3}] };

afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();});

describe('contact routing',()=>{
    it('merges pending resync edits without reviving stale fields or exposing ownership', async()=>{
        vi.stubEnv('TOKKO_SHARDS',JSON.stringify([{...sample,id:'db2'}]));
        vi.stubGlobal('fetch',vi.fn(async()=>Response.json([{version:'v',body:{
            id:'c',page_id:'p',psid:'u',best_contact_hours:[{hour:8}],interaction_count:9,
            profile_pic:'before',best_contact_confidence:'old'
        }}])));
        const rows=await readShardDetails([{id:'c',page_id:'p',psid:'u',profile_version:'v',
            profile_pending:true,best_contact_hours:[],interaction_count:0,profile_pic:null,best_contact_confidence:'new'}],'p');
        expect(rows).toEqual([{id:'c',page_id:'p',psid:'u',best_contact_hours:[],interaction_count:0,
            profile_pic:'before',best_contact_confidence:'new'}]);
    });
    it('requires explicit full coverage for compact Pages and rejects partial rebuilds',async()=>{
        const slots=Array.from({length:16},(_,bucket)=>({bucket,bucketCount:16,node:'east',token:String(bucket),total:0}));
        const rpc=vi.fn().mockResolvedValue({blocks:16,indexed:0,count:0,items:[]});
        expect(await searchDirectory(slots,[sample],'page','',0,10,rpc)).toEqual({ids:[],count:0});
        expect(await searchDirectory(slots.slice(1),[sample],'page','',0,10,rpc)).toBeNull();
        expect(await searchDirectory(slots.map(s=>({...s,bucketCount:256})),[sample],'page','',0,10,rpc)).toBeNull();
        expect(await searchDirectory(slots.map(({bucketCount,...s})=>s),[sample],'page','',0,10,rpc)).toBeNull();
        expect(rpc).toHaveBeenCalledTimes(1);
    });
    it('holds small Pages together and distributes large Pages evenly with minimal movement',()=>{
        const buckets = new Set<number>();
        for (let i=0; i<4096 && buckets.size<256; i++) buckets.add(bucket('page',String(i)));
        expect(buckets.size).toBe(256);
        let moved=0;
        for (const slot of buckets) {
            const key = 'page:'+slot;
            const old=winner(key,[one,two]);
            const next=winner(key,[three,two,one]);
            expect([old,'west']).toContain(next);
            if(old!==next) moved++;
        }
        expect(moved).toBeGreaterThan(50);
        expect(moved).toBeLessThan(128);
        expect(placementKey('page','a',true)).toBe('page:'+bucket('page','a'));
        expect(placementKey('page','a',false)).toBe(placementKey('page','b',false));
    });
    it('keeps growth-only, unhealthy and over-capacity destinations out of moves',()=>{
        const base={mode:'balance',isNew:false,current:'primary',preferred:'east',nodes:[one,two]};
        expect(destination(base)).toBe('east');
        expect(destination({...base,mode:'growth'})).toBe('primary');
        expect(destination({...base,mode:'growth',isNew:true})).toBe('east');
        expect(destination({...base,nodes:[one,{...two,healthy:false}]})).toBe('primary');
        expect(destination({...base,nodes:[one,{...two,usedMB:425}]})).toBe('primary');
    });
    it('keeps the existing database path local with no configuration',async()=>{
        vi.stubEnv('TOKKO_SHARDS','');
        const fetch=vi.fn();
        vi.stubGlobal('fetch',fetch);
        const rows=[{id:'c',best_contact_hours:[{hour:3}]}];
        expect(await readShardDetails(rows,'p')).toEqual(rows);
        expect(fetch).not.toHaveBeenCalled();
        await expect(readShardDetails([{id:'c',best_contact_hours:ref}],'p')).rejects.toMatchObject({status:503});
    });
    it.each([[sample,sample],[sample,{...sample,id:'west'}],[{...sample,id:'primary'}],
        [{...sample,project:primary}],[{...sample,project:'attacker.example.com'}],[{...sample,limitMB:-1}],
        [{...sample,key:'sb_publishable_fake'}],[{...sample,id:'bad/id'}]])('rejects unsafe stores',(...values)=>{
        expect(()=>configuration(JSON.stringify(values),primary)).toThrow('Invalid database');
    });
    it('never puts the backend secret in the URL or forwards redirects',async()=>{
        const send=vi.fn().mockResolvedValue({ok:true,json:async()=>[]});
        await shardRpc(sample,'read',{},send);
        expect(send).toHaveBeenCalledWith('https://'+sample.project+'.supabase.co/rest/v1/rpc/tokko_shard_read',
            expect.objectContaining({redirect:'error',cache:'no-store',headers:expect.objectContaining({apikey:sample.key})}));
    });
    it('reassembles mixed reads by identity, preserving order and bounded requests',async()=>{
        const local={id:'local',best_contact_hours:[]};
        const rows=[local,...Array.from({length:102},()=>({id:'c',best_contact_hours:ref}))];
        const rpc=vi.fn().mockResolvedValue([item]);
        const result=await resolveRows(rows,'p',null,[sample],rpc);
        expect(result[0]).toEqual(local);
        expect(result[102].best_contact_hours).toEqual(item.body);
        expect(rpc).toHaveBeenCalledTimes(2);
        expect(rows[1].best_contact_hours).toBe(ref);
    });
    it('skips the directory entirely while DB2 is on standby',async()=>{
        vi.stubEnv('TOKKO_SHARDS',JSON.stringify([{...sample,state:'standby'}]));
        const rpc=vi.fn();
        const db={rpc} as unknown as Parameters<typeof indexedContacts>[0];
        expect(await indexedContacts(db,'page','',0,25)).toBeNull();
        expect(rpc).not.toHaveBeenCalled();
    });
    it('uses the combined owner view even with a configured legacy directory after cutover',async()=>{
        vi.stubEnv('TOKKO_HORIZONTAL_OWNERS','1');
        vi.stubEnv('TOKKO_SHARDS',JSON.stringify([{...sample,id:'db2'}]));
        const fetch=vi.fn();
        vi.stubGlobal('fetch',fetch);
        const rpc=vi.fn();
        const db={rpc} as unknown as Parameters<typeof indexedContacts>[0];
        expect(await indexedContacts(db,'page','',0,25)).toBeNull();
        expect(await indexedContacts(db,'page','new contact',0,25)).toBeNull();
        expect(await readShardDetails([{id:'c',profile_version:null,profile_pending:false,name:'Owner'}],'page'))
            .toEqual([{id:'c',name:'Owner'}]);
        expect(rpc).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
    });
    it('merges shards using microsecond precision and rejects changes during a Page read',async()=>{
        const first='11111111-1111-4111-8111-111111111111';
        const second='22222222-2222-4222-8222-222222222222';
        const remote={...three,key:sample.key};
        vi.stubEnv('TOKKO_SHARDS',JSON.stringify([sample,remote]));
        const manifest=Array.from({length:256},(_,bucket)=>({bucket,node:bucket%2?'east':'west',
            total:bucket<2?1:0,token:String(bucket)}));
        const rpc=vi.fn().mockResolvedValue({data:manifest});
        const query={select:vi.fn().mockReturnThis(),eq:vi.fn().mockReturnThis(),
            in:vi.fn().mockResolvedValue({data:[{id:first},{id:second}]})};
        const db={rpc,from:()=>query} as unknown as Parameters<typeof indexedContacts>[0];
        vi.stubGlobal('fetch',vi.fn(async(url:string)=>{
            const east=url.includes(sample.project);
            return {ok:true,json:async()=>({blocks:128,indexed:1,count:1,items:[
                {id:east?first:second,stamp:east?'1777000000000001':'1777000000000002'}]})};
        }));
        const result=await indexedContacts(db,'page','',0,25);
        expect(result?.data.map(r=>r.id)).toEqual([second,first]);
        expect(query.eq).toHaveBeenCalledWith('page_id','page');
        rpc.mockResolvedValueOnce({data:manifest}).mockResolvedValueOnce({data:null});
        expect(await indexedContacts(db,'page','',0,25)).toBeNull();
        vi.stubGlobal('fetch',vi.fn().mockRejectedValue(Error('offline')));
        expect(await indexedContacts(db,'page','',0,25)).toBeNull();
    });
    it.each([[],[{...item,contact_id:'bad'}],[{...item,page_id:'bad'}],[{...item,campaign_id:'wrong'}],
        [{...item,token:'bad'}],[item,item],[{...item,body:'bad'}]])('fails closed on missing or untrusted details',async(...results)=>{
        await expect(resolveRows([{id:'c',best_contact_hours:ref}],'p',null,[sample],vi.fn().mockResolvedValue(results))).rejects.toThrow();
    });
});
