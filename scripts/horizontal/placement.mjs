// The same 4096 placement records cover all Pages. The coordinator needs
// only aggregates, not a directory of contact identities.
export function placement(counts, nodes) {
    if (!Array.isArray(nodes) || nodes.length<2 || new Set(nodes).size!==nodes.length ||
        nodes.some(n=>!/^[a-z][a-z0-9_]{0,11}$/.test(n)) ||
        counts.length!==4096 || !Array.from(counts).every(n=>Number.isSafeInteger(n)&&n>=0))
        throw Error('Invalid placement inputs');
    const totals=nodes.map(()=>0);
    const slots=nodes.map(()=>0);
    const records=counts.map((n,bucket)=>({n,bucket})).sort((a,b)=>b.n-a.n||a.bucket-b.bucket);
    for (const row of records) {
        let i=0;
        for(let j=1;j<nodes.length;j++) {
            if(totals[j]<totals[i] || (totals[j]===totals[i] && slots[j]<slots[i])) i=j;
        }
        row.node=nodes[i];
        totals[i]+=row.n;
        slots[i]++;
    }
    return {totals,records:records.sort((a,b)=>a.bucket-b.bucket)};
}

// Move only if the load difference strictly improves. Never assign a
// bucket to a substitute database on timeout.
export function nextMove(records, nodes) {
    const sizes=new Map(nodes.map(node=>[node,0]));
    for(const {node,n} of records) {
        if(!sizes.has(node)||!Number.isSafeInteger(n)||n<0) throw Error('Invalid load');
        sizes.set(node,sizes.get(node)+n);
    }
    const sorted=[...sizes.keys()].sort((a,b)=>sizes.get(a)-sizes.get(b));
    const dest=sorted[0],source=sorted.at(-1);
    const gap=sizes.get(source)-sizes.get(dest);
    const best=records.filter(r=>r.node===source&&r.n>0&&r.n<gap)
        .sort((a,b)=>Math.abs(gap-2*a.n)-Math.abs(gap-2*b.n)||a.bucket-b.bucket)[0];
    return best ? {...best,destination:dest} : null;
}

// The hosted two-store runner assigns half the *key space* to each node.
// Giving empty buckets an owner is necessary for future inserts on sparse
// installations. Decisions only use stable bucket numbers and counts, so
// completing a partial plan cannot change its remaining destinations.
export function twoStoreTargets(records, fixedDb2 = null) {
    if (!Array.isArray(records) || records.length !== 4096 ||
        records.some((r, i) => r.bucket !== i || !['primary', 'db2'].includes(r.node) ||
            !Number.isSafeInteger(r.n) || r.n < 0 || !Number.isSafeInteger(r.queued) || r.queued < 0 ||
            (r.n === 0 && r.queued !== 0))) throw Error('Invalid bucket inventory');
    if (fixedDb2 !== null) {
        if (!Array.isArray(fixedDb2) || fixedDb2.length !== 2048 || new Set(fixedDb2).size !== 2048 ||
            fixedDb2.some(id => !Number.isInteger(id) || id < 0 || id >= 4096)) throw Error('Invalid target layout');
        return new Set(fixedDb2);
    }
    const sorted = [...records].sort((a,b) => b.n - a.n || b.queued - a.queued || a.bucket - b.bucket);
    const pairs = [];
    for (let i = 0; i < sorted.length; i += 2) {
        const a = sorted[i], b = sorted[i + 1];
        pairs.push({ a, b, contacts: a.n - b.n, queued: a.queued - b.queued });
    }
    pairs.sort((a,b) => b.contacts - a.contacts || Math.abs(b.queued) - Math.abs(a.queued) || a.a.bucket - b.a.bucket);
    const targets = new Set();
    let contactGap = 0, queueGap = 0;
    for (const { a, b, contacts, queued } of pairs) {
        // Place the larger half on the lighter node. Equal contact gains
        // permit a second choice based on the pending audience.
        const flip = contactGap * contacts > 0 || (contactGap * contacts === 0 && queueGap * queued > 0);
        targets.add(flip ? a.bucket : b.bucket);
        contactGap += flip ? -contacts : contacts;
        queueGap += flip ? -queued : queued;
    }
    return targets;
}
