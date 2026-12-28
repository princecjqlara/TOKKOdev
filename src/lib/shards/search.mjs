import { shardRpc } from './transport.mjs';

function order(a,b) {
    if (a.stamp === b.stamp) return a.id < b.id ? -1 : a.id === b.id ? 0 : 1;
    if (a.stamp === null) return -1;
    if (b.stamp === null) return 1;
    return BigInt(a.stamp)>BigInt(b.stamp) ? -1 : 1;
}

// Merge exact local top-K prefixes. The final Page-filtered lookup on the primary
// remains authoritative. A missing or stale projection never implies zero matches.
export async function searchDirectory(manifest,nodes,page,search,offset,size,rpc=shardRpc) {
    const limit = offset + size;
    if (!Array.isArray(manifest) || ![16,256].includes(manifest.length) || !Number.isSafeInteger(offset) || offset<0 ||
        !Number.isSafeInteger(size) || size<1 || size>100 || limit>1000 || search.length>120) return null;
    const groups=new Map();
    for (const [i,slot] of manifest.entries()) {
        if (slot.bucket!==i || (slot.bucketCount??256)!==manifest.length || !Number.isSafeInteger(slot.total) || slot.total<0) return null;
        if (!groups.has(slot.node)) groups.set(slot.node,[]);
        groups.get(slot.node).push(slot);
    }
    const items=[];
    let total=0;
    const queue=[...groups];
    while (queue.length) {
        await Promise.all(queue.splice(0,4).map(async ([id,slots])=>{
            const target=nodes.find(n=>n.id===id);
            if (!target) throw Error('Missing database');
            const result=await rpc(target,'search',{p_page:page,p_tokens:slots.map(s=>s.token),p_search:search,p_limit:limit});
            if (result.blocks!==slots.length || result.indexed!==slots.reduce((n,s)=>n+s.total,0) ||
                !Number.isSafeInteger(result.count) || result.count<0 || result.count>result.indexed ||
                (!search && result.count!==result.indexed) ||
                !Array.isArray(result.items) || result.items.length!==Math.min(limit,result.count) ||
                result.items.some(row=>typeof row.id!=='string' ||
                    !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(row.id) ||
                    (row.stamp!==null && !/^-?\d+$/.test(row.stamp)))) throw Error('Incomplete shard index');
            total+=result.count;
            items.push(...result.items);
        }));
    }
    if (new Set(items.map(r=>r.id)).size!==items.length) return null;
    return {ids:items.sort(order).slice(offset,limit).map(row=>row.id),count:total};
}
