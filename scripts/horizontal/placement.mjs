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
