// Both clients must use autocommit. Acknowledge only after the coordinator
// commits. A crash after that commit is recovered by replaying the claim.
export async function settleReceipts(coordinator,owner,afterCommit=async()=>{}) {
    const {rows}=await owner.query(`SELECT claim_token,campaign_id,page_id,outcome
        FROM horizontal.receipt_outbox WHERE acknowledged_at IS NULL
        ORDER BY completed_at,claim_token LIMIT 100`);
    for(const r of rows) {
        const {rows:[entry]}=await coordinator.query(
            'SELECT horizontal.apply_receipt($1,$2,$3,$4) ok',
            [r.claim_token,r.campaign_id,r.page_id,r.outcome]);
        if(!entry?.ok)throw Error('Receipt was not counted');
        await afterCommit();
        const {rows:[ack]}=await owner.query('SELECT horizontal.ack_receipt($1) ok',[r.claim_token]);
        if(!ack?.ok)throw Error('Receipt was not acknowledged');
    }
    return rows.length;
}
