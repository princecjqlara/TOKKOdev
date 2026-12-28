import { horizontalContacts } from './horizontal.mjs';

// Connections are server-owned and bound to specific databases by the caller.
// Keep the layout check request-scoped. An incomplete layout never produces
// partial counts or an implicit write to the primary.
export function postgresContacts(authorizedPage, coordinator, clients) {
    let layout;
    async function stores() {
        const { rows:[r] } = await coordinator.query(`
            SELECT count(*)::int slots, bool_and(state='ready') ready,
                array_agg(DISTINCT node ORDER BY node) nodes,
                md5(string_agg(bucket||':'||node||':'||epoch,',' ORDER BY bucket)) revision
            FROM horizontal.owners`);
        if (r.slots!==4096 || !r.ready || (layout && r.revision!==layout) ||
            r.nodes.some(id=>!clients.has(id))) throw Error('Layout unavailable');
        layout=r.revision;
        return r.nodes;
    }
    const contacts=horizontalContacts(authorizedPage,{
        stores,
        async resolve(page,psids) {
            const {rows}=await coordinator.query(`
                SELECT psid,bucket,node,epoch::float8 epoch
                FROM unnest($2::text[]) req(psid)
                JOIN horizontal.owners ON bucket=horizontal.bucket_for($1,psid)
                WHERE state='ready'`,[page,psids]);
            return rows;
        },
        async upsert(node,page,batch) {
            const {rows:[r]}=await clients.get(node).query(
                'SELECT horizontal.upsert_contacts($1,$2::jsonb) saved',[page,JSON.stringify(batch)]);
            return r.saved;
        },
        async byIds(node,page,ids) {
            const {rows}=await clients.get(node).query(
                'SELECT to_jsonb(c) AS item FROM horizontal.live_contacts c WHERE page_id=$1 AND id=ANY($2::uuid[])',
                [page,ids]);
            return rows.map(r=>r.item);
        },
        async list(node,page,{limit,search}) {
            const {rows}=await clients.get(node).query(`
                SELECT to_jsonb(c) AS item,count(*) OVER()::int total
                FROM horizontal.live_contacts c WHERE page_id=$1
                AND ($2='' OR strpos(lower(name),lower($2))>0)
                ORDER BY last_interaction_at DESC NULLS LAST,id LIMIT $3`,[page,search??'',limit]);
            return {rows:rows.map(r=>r.item),count:rows[0]?.total??0};
        }
    });
    return contacts;
}
