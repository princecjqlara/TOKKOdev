import { nextMove } from './placement.mjs';
import { moveBucket } from './move.mjs';

// Bounded maintenance tick, using dedicated SQL sessions. Resume unfinished
// work first. An unreachable owner must never be treated as an empty owner.
export async function balanceOnce(coordinator,clients,{limitBytes=400000000}={}) {
    if(clients.size<2 || !Number.isSafeInteger(limitBytes) || limitBytes<=0)throw Error('Invalid topology');
    const {rows:[{locked}]}=await coordinator.query(
        "SELECT pg_try_advisory_lock(hashtextextended('tokko.horizontal.balance',0)) locked");
    if(!locked)return 'busy';
    try {
        const {rows}=await coordinator.query('SELECT * FROM horizontal.owners ORDER BY bucket');
        if(rows.length!==4096)throw Error('Incomplete layout');
        const retry=rows.find(r=>r.state!=='ready');
        if(retry){
            await moveBucket(coordinator,clients,{...retry,epoch:Number(retry.epoch)});
            return 'resumed';
        }
        const capacity=new Map();
        for(const [node,db] of clients){
            const {rows:[{size}]}=await db.query('SELECT pg_database_size(current_database()) AS size');
            capacity.set(node,Number(size));
            const inventory=await db.query(`
                SELECT b.bucket,b.epoch,b.active,count(c.id)::int n
                FROM horizontal.buckets b LEFT JOIN horizontal.contacts c USING(bucket)
                GROUP BY b.bucket ORDER BY b.bucket`);
            for(const slot of inventory.rows){
                const r=rows[slot.bucket];
                if(!slot.active || r.node!==node || Number(r.epoch)!==Number(slot.epoch) || r.n!==undefined)
                    throw Error('Inconsistent bucket ownership');
                r.n=slot.n;
            }
        }
        const move=nextMove(rows,[...clients.keys()]);
        if(!move)return 'balanced';
        if(!(capacity.get(move.destination)<limitBytes))return 'capacity-hold';
        await moveBucket(coordinator,clients,{...move,epoch:Number(move.epoch)});
        return 'moved';
    } finally {
        await coordinator.query("SELECT pg_advisory_unlock(hashtextextended('tokko.horizontal.balance',0))");
    }
}
