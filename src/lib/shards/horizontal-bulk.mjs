import { postgresContacts } from './horizontal-postgres.mjs';
import { horizontalBucket } from './horizontal.mjs';

// Only accepts a Page-bound draft produced after access and eligibility checks.
// Every owner must be gated OFF. This function cannot start a campaign.
// Retry the same selection and draft ID following a partial failure.
export async function prepareDraft(coordinator,clients,draft,ids) {
    if(!draft?.page_id || !draft.id || draft.status!=='draft' || !ids?.length)
        throw Error('Expected a Page-bound draft and a selection');
    const api=postgresContacts({page_id:draft.page_id},coordinator,clients);
    const selected=await api.byIds(ids);
    const {rows}=await coordinator.query(
        "SELECT bucket,node,epoch FROM horizontal.owners WHERE state='ready'");
    if(rows.length!==4096)throw Error('Unstable placement');
    const routes=new Map(rows.map(r=>[r.bucket,r]));
    const groups=new Map();
    for(const c of selected) {
        const {node,epoch}=routes.get(horizontalBucket(c.page_id,c.psid));
        if(!groups.has(node))groups.set(node,[]);
        groups.get(node).push({id:c.id,epoch:String(epoch)});
    }
    for(const [node,batch] of groups) {
        const db=clients.get(node);
        await db.query('BEGIN');
        try {
            const {rows:gates}=await db.query(`SELECT 1 FROM horizontal.campaign_gates
                WHERE campaign_id=$1 AND page_id=$2 AND NOT active AND manual_stop FOR SHARE`,
                [draft.id,draft.page_id]);
            if(gates.length!==1)throw Error('Draft is not stopped');
            for(let i=0;i<batch.length;i+=500){
                const part=batch.slice(i,i+500);
                const {rows:found}=await db.query(`SELECT c.id FROM horizontal.contacts c
                    JOIN horizontal.buckets b USING(bucket)
                    JOIN jsonb_to_recordset($1::jsonb) AS r(id uuid,epoch bigint) ON c.id=r.id AND b.epoch=r.epoch
                    WHERE c.page_id=$2 AND b.active ORDER BY bucket,c.id FOR SHARE OF b,c`,
                    [JSON.stringify(part),draft.page_id]);
                if(found.length!==part.length)throw Error('Selection changed');
                await db.query(`INSERT INTO horizontal.campaign_recipients(campaign_id,contact_id)
                    SELECT $1,unnest($2::uuid[]) ON CONFLICT(campaign_id,contact_id) DO NOTHING`,
                    [draft.id,part.map(c=>c.id)]);
            }
            await db.query('COMMIT');
        } catch(error) {
            await db.query('ROLLBACK').catch(()=>{});
            throw error;
        }
    }
    // Verify the whole draft, including unexpected rows from a different
    // selection. Never activate or implicitly discard a conflicting draft.
    const remaining=new Set(ids);
    for(const client of clients.values()) {
        const {rows:recipients}=await client.query(`SELECT r.contact_id,c.page_id,r.status,r.claim_token,r.claimed_at
            FROM horizontal.campaign_recipients r JOIN horizontal.contacts c ON c.id=r.contact_id
            WHERE r.campaign_id=$1`,[draft.id]);
        for(const r of recipients) {
            if(!remaining.delete(r.contact_id)||r.page_id!==draft.page_id||r.status!=='pending'||r.claim_token||r.claimed_at)
                throw Error('Draft reconciliation failed');
        }
    }
    if(remaining.size)throw Error('Draft incomplete');
    await api.byIds(ids);
    return {recipients:ids.length,owners:groups.size};
}
