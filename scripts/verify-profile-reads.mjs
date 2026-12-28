// Check only live locators selected by the primary. Never log profiles or IDs.
import { createClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';
import { serverShards, shardRpc } from '../src/lib/shards/transport.mjs';

async function verify() {
    const project='ucirfbweulbvjxmvtiox';
    const origin='https://'+project+'.supabase.co';
    if (origin!==process.env.NEXT_PUBLIC_SUPABASE_URL) throw Error();
    const store=serverShards(project).find(node=>node.id==='db2');
    if (store?.project!=='loqtapnuzakkpadpdpqn') throw Error();
    const admin=createClient(origin,process.env.SUPABASE_SERVICE_ROLE_KEY,{
        auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}
    });
    const {data,error}=await admin.from('contacts')
        .select('id,page_id,psid,profile_version,profile_pending,profile_pic,best_contact_hours,best_contact_confidence,interaction_count')
        .not('profile_version','is',null).order('id').limit(500);
    if (error || !data?.length) throw Error();
    const fields=['profile_pic','best_contact_hours','best_contact_confidence','interaction_count'];
    if (!data.every(row=>row.profile_pending || fields.every(field=>row[field]===null))) throw Error();
    const groups=Map.groupBy(data,row=>row.page_id);
    let checked=0,slowest=0;
    for (const [page,rows] of groups) {
        const expected=new Map(rows.map(row=>[row.id,row]));
        const args={p_page:page,p_ids:rows.map(row=>row.id),p_versions:rows.map(row=>row.profile_version)};
        const start=Date.now();
        const result=await shardRpc(store,'profiles',args);
        slowest=Math.max(slowest,Date.now()-start);
        if (!Array.isArray(result) || result.length!==rows.length) throw Error();
        for (const {version,body} of result) {
            const row=expected.get(body.id);
            if (!row || row.profile_version!==version || row.page_id!==body.page_id || row.psid!==body.psid ||
                !fields.every(field=>field in body) || !(body.best_contact_hours===null || Array.isArray(body.best_contact_hours))) throw Error();
            expected.delete(body.id);
        }
        if (expected.size) throw Error();
        if (!checked) {
            const other=await shardRpc(store,'profiles',{...args,p_page:randomUUID()});
            if (!Array.isArray(other) || other.length) throw Error();
        }
        checked+=rows.length;
    }
    console.log(JSON.stringify({readOnly:true,checked,pages:groups.size,wrongPageDenied:true,slowestMs:slowest}));
}
verify().catch(()=>{console.error('Profile verification incomplete. Check DB2 connectivity and rerun after concurrent edits.');process.exitCode=1;});
