// Private tables only. Pass dedicated connections, never pooled queries.
import { createHash } from 'node:crypto';
export const relations=['contacts','contact_tags','workflow_automation_states',
    'outbound_message_events','tokko_inquiry_events','campaign_recipients',
    'contact_interaction_hourly_stats','campaign_delivery_failures'];
const guard=condition=>{if(!condition)throw Error('Ownership or transfer invariant failed');};
async function transaction(db,run) {
    await db.query('BEGIN');
    try {
        await db.query("SET LOCAL time zone 'UTC'");
        await db.query("SET LOCAL lock_timeout='1500ms'");
        const result=await run();
        await db.query('COMMIT');
        return result;
    } catch(error) {
        await db.query('ROLLBACK').catch(()=>{});
        throw error;
    }
}

// Preserve bigint IDs, binary fields and fractional timestamps as PostgreSQL
// JSON text. Do not round-trip through JavaScript numbers.
// One statement keeps all eight reads on the same snapshot and removes
// seven network round trips from each source or destination verification.
const snapshotSQL='WITH people AS MATERIALIZED (SELECT id FROM horizontal.contacts WHERE bucket=$1) SELECT '+
    relations.map(name=>{
        const where=name==='contacts'?'bucket=$1':'contact_id IN (SELECT id FROM people)';
        return `(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text COLLATE "C"),'[]')::text
            FROM horizontal.${name} t WHERE ${where}) AS ${name}`;
    }).join(', ');
export async function snapshot(db,bucket) {
    const {rows:[data]}=await db.query(snapshotSQL,[bucket]);
    guard(data && relations.every(name=>typeof data[name]==='string'));
    return data;
}
export function fingerprint(data) {
    const hash=createHash('sha256');
    for(const name of relations) {
        guard(typeof data[name]==='string');
        hash.update(name).update('\0').update(data[name]).update('\0');
    }
    return hash.digest('hex');
}
export async function stage(db,bucket,epoch,data) {
    const digest=fingerprint(data);
    await transaction(db,async()=>{
        await db.query('INSERT INTO horizontal.buckets(bucket,epoch,active) VALUES($1,$2,false) ON CONFLICT DO NOTHING',[bucket,epoch]);
        const {rows}=await db.query('SELECT 1 FROM horizontal.buckets WHERE bucket=$1 AND epoch=$2 AND NOT active FOR UPDATE',[bucket,epoch]);
        guard(rows.length===1);
        const current=await snapshot(db,bucket);
        if(fingerprint(current)===digest)return;
        guard(relations.every(name=>current[name]==='[]'));
        for(const name of relations) {
            if(data[name]==='[]')continue;
            const scope=name==='contacts'?'bucket=$2':
                'contact_id IN (SELECT id FROM horizontal.contacts WHERE bucket=$2)';
            const {rows:[check]}=await db.query(`WITH inserted AS (
                INSERT INTO horizontal.${name}
                SELECT * FROM jsonb_populate_recordset(NULL::horizontal.${name},$1::jsonb)
                WHERE ${scope} RETURNING 1
            ) SELECT count(*)=jsonb_array_length($1::jsonb) AS complete FROM inserted`,[data[name],bucket]);
            guard(check.complete);
        }
        guard(fingerprint(await snapshot(db,bucket))===digest);
    });
}

// Persist intent before freezing the old owner. Each transition is guarded
// by the coordinator row lock and can be repeated after a lost commit reply.
export async function moveBucket(coordinator,clients,{bucket,node,epoch,destination},checkpoint=async()=>{}) {
    const source=clients.get(node),target=clients.get(destination);
    guard(source&&target&&source!==target&&Number.isSafeInteger(epoch)&&epoch>0);
    const key=[bucket,epoch],next=[bucket,epoch+1];
    for(let step=0;step<5;step++) {
        const done=await transaction(coordinator,async()=>{
            const {rows:[r]}=await coordinator.query('SELECT * FROM horizontal.owners WHERE bucket=$1 FOR UPDATE',[bucket]);
            if(r?.state==='ready'&&r.node===destination&&Number(r.epoch)===epoch+1)return true;
            guard(r?.node===node&&Number(r.epoch)===epoch);
            if(r.state==='ready') {
                await coordinator.query("UPDATE horizontal.owners SET state='moving',destination=$2 WHERE bucket=$1",[bucket,destination]);
                return false;
            }
            guard(r.destination===destination);
            if(r.state==='moving') {
                const data=await transaction(source,async()=>{
                    const {rows}=await source.query('UPDATE horizontal.buckets SET active=false WHERE bucket=$1 AND epoch=$2 RETURNING bucket',key);
                    guard(rows.length===1);
                    return snapshot(source,bucket);
                });
                await checkpoint('frozen');
                await stage(target,...next,data);
                await checkpoint('staged');
                await coordinator.query("UPDATE horizontal.owners SET state='verified',digest=$2 WHERE bucket=$1",[bucket,fingerprint(data)]);
                return false;
            }
            if(r.state==='verified') {
                await transaction(target,async()=>{
                    const {rows}=await target.query('SELECT 1 FROM horizontal.buckets WHERE bucket=$1 AND epoch=$2 AND NOT active FOR UPDATE',next);
                    guard(rows.length===1&&fingerprint(await snapshot(target,bucket))===r.digest);
                    await transaction(source,async()=>{
                        const {rows:[old]}=await source.query('SELECT * FROM horizontal.buckets WHERE bucket=$1 FOR UPDATE',[bucket]);
                        if(!old) {
                            guard((await snapshot(source,bucket)).contacts==='[]');
                            return;
                        }
                        // Lock parents before children so concurrent FK inserts
                        // cannot enter between the last comparison and cleanup.
                        await source.query('SELECT id FROM horizontal.contacts WHERE bucket=$1 FOR UPDATE',[bucket]);
                        for(const name of relations.slice(1)) {
                            await source.query(`SELECT 1 FROM horizontal.${name} WHERE contact_id IN
                                (SELECT id FROM horizontal.contacts WHERE bucket=$1) FOR UPDATE`,[bucket]);
                        }
                        guard(!old.active&&Number(old.epoch)===epoch&&fingerprint(await snapshot(source,bucket))===r.digest);
                        for(const name of relations.slice(1).reverse()) {
                            await source.query(`DELETE FROM horizontal.${name} WHERE contact_id IN
                                (SELECT id FROM horizontal.contacts WHERE bucket=$1)`,[bucket]);
                        }
                        await source.query('DELETE FROM horizontal.contacts WHERE bucket=$1',[bucket]);
                        await source.query('DELETE FROM horizontal.buckets WHERE bucket=$1',[bucket]);
                    });
                    await checkpoint('collected');
                });
                await coordinator.query("UPDATE horizontal.owners SET state='published' WHERE bucket=$1",[bucket]);
                return false;
            }
            guard(r.state==='published');
            await transaction(target,async()=>{
                const {rows:[slot]}=await target.query('SELECT active FROM horizontal.buckets WHERE bucket=$1 AND epoch=$2 FOR UPDATE',next);
                guard(slot);
                if(!slot.active) {
                    guard(fingerprint(await snapshot(target,bucket))===r.digest);
                    await target.query('UPDATE horizontal.buckets SET active=true WHERE bucket=$1 AND epoch=$2',next);
                }
            });
            await checkpoint('activated');
            await coordinator.query("UPDATE horizontal.owners SET node=destination,destination=NULL,epoch=epoch+1,state='ready',digest=NULL WHERE bucket=$1",[bucket]);
            return true;
        });
        if(done)return;
    }
    throw Error('Incomplete bucket move');
}
