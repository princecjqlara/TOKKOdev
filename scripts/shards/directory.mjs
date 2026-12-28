import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { PRIMARY, winner } from '../../src/lib/shards/placement.mjs';
import { shardRpc } from '../../src/lib/shards/transport.mjs';
import { fingerprint, transaction } from './worker.mjs';

// Bounded independent projections. Dirty markers remain visible to readers until
// the exact set seen before copying is acknowledged. Concurrent events survive.
export async function indexStep(db,nodes,mode,rpc=shardRpc,limit=8) {
    if (!Number.isInteger(limit) || limit<1 || limit>16) throw Error('Invalid directory batch');
    const state=(await db.query('SELECT * FROM app_private.shard_progress')).rows[0];
    if (state.layout!==fingerprint(nodes,mode)) throw Error('Register layout first');
    if (!state.indexing) return { indexed:0,idle:true };
    const targets=nodes.filter(n=>n.id!==PRIMARY && n.state==='active' && !state.restricted.includes(n.id));
    if (!targets.length || targets.some(n=>!n.healthy || n.usedMB>=n.limitMB*0.85)) return { indexed:0,idle:true };
    const pages=(await db.query('SELECT * FROM app_private.shard_split_pages ORDER BY page_id')).rows;
    const tasks=[];
    for (const {page_id:page,bucket_count:width=256} of pages) {
        const existing=(await db.query(`SELECT bucket,node,EXISTS(SELECT FROM app_private.shard_dirty d
            WHERE d.page_id=s.page_id AND d.bucket=s.bucket) AS dirty
            FROM app_private.shard_directory s WHERE page_id=$1`,[page])).rows;
        const byBucket=new Map(existing.map(row=>[row.bucket,row]));
        for(let b=0;b<width;b++) {
            const owner=winner(page+':'+b,targets);
            const current=byBucket.get(b);
            if (!current || current.node!==owner || current.dirty) {
                tasks.push({page,width,bucket:b,node:owner,token:randomBytes(16).toString('base64url'),
                    priority:current ? (current.node===owner?2:1) : 0});
            }
        }
    }
    if (!tasks.length) return { indexed:0,idle:true };
    // Finish initial coverage before refreshing hot buckets. Rotate to avoid starvation.
    const offset=Number(state.generation)%tasks.length;
    const rotated=[...tasks.slice(offset),...tasks.slice(0,offset)].sort((a,b)=>a.priority-b.priority);
    const page=rotated[0].page;
    const batch=rotated.filter(item=>item.page===page).slice(0,limit);
    const buckets=batch.map(t=>t.bucket);
    const dirty=(await db.query(`SELECT id FROM app_private.shard_dirty WHERE page_id=$1 AND bucket=ANY($2::int[])`,
        [page,buckets])).rows.map(r=>r.id);
    // The installed store sorts descending, with SQL nulls first. Encode
    // missing times below every real contact timestamp to match the app.
    const rows=(await db.query(`SELECT id,name,coalesce((extract(epoch FROM last_interaction_at)*1000000)::bigint::text,
            '-9223372036854775808') AS stamp,
        app_private.shard_bucket(page_id,psid)%$3::int AS bucket FROM public.contacts
        WHERE page_id=$1 AND app_private.shard_bucket(page_id,psid)%$3::int=ANY($2::int[]) ORDER BY id`,
        [page,buckets,rotated[0].width])).rows;
    await db.query(`INSERT INTO app_private.shard_retired(node,token,eligible_at)
        SELECT node,token,now()+interval '15 minutes' FROM jsonb_to_recordset($1::jsonb) v(node text,token text)`,
        [JSON.stringify(batch)]);
    for (let i=0;i<batch.length;i+=3) {
        await Promise.all(batch.slice(i,i+3).map(async task=>{
            const entries=rows.filter(r=>r.bucket===task.bucket).map(({id,name,stamp})=>({id,name,stamp}));
            const target=nodes.find(n=>n.id===task.node);
            const args={p_page:page,p_token:task.token};
            if (await rpc(target,'index_store',{...args,p_entries:entries})!==entries.length ||
                !isDeepStrictEqual(entries,await rpc(target,'index_verify',args))) throw Error('Directory verification failed');
            task.total=entries.length;
        }));
    }
    await transaction(db,async()=>{
        const result=await db.query(`UPDATE app_private.shard_progress SET generation=generation+1,last_run=now()
            WHERE generation=$1 RETURNING generation`,[state.generation]);
        if (!result.rows.length) throw Error('Competing directory writer');
        const released=await db.query(`DELETE FROM app_private.shard_retired r USING
            jsonb_to_recordset($1::jsonb) AS b(node text,token text)
            WHERE r.node=b.node AND r.token=b.token AND r.eligible_at>now() RETURNING r.token`,[JSON.stringify(batch)]);
        if (released.rows.length!==batch.length) throw Error('Expired directory reservation');
        await db.query(`INSERT INTO app_private.shard_directory(page_id,bucket,node,token,total)
            SELECT $1,bucket,node,token,total FROM jsonb_to_recordset($2::jsonb)
                AS r(bucket integer,node text,token text,total int)
            ON CONFLICT(page_id,bucket) DO UPDATE SET node=excluded.node,token=excluded.token,total=excluded.total`,
            [page,JSON.stringify(batch)]);
        if (dirty.length) await db.query('DELETE FROM app_private.shard_dirty WHERE id=ANY($1::bigint[])',[dirty]);
    });
    return { indexed:batch.length,idle:false };
}
