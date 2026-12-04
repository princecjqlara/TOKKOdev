// Usage: node scripts/report-operation-cost.mjs traces.jsonl workload.json [allocated-billing.json]
// Billing is actual interval cost allocated by operation, inclusive of failed attempts.
// Never infer pricing from latency or treat sampled observations as billing measurements.
import fs from 'node:fs';
const [tracePath, workloadPath, billingPath] = process.argv.slice(2);
const workload = JSON.parse(fs.readFileSync(workloadPath,'utf8'));
const from = Date.parse(workload.started_at), to = Date.parse(workload.ended_at);
if (!Number.isFinite(from) || !(to>from)) throw Error('Workload sample needs a valid UTC interval');
const billing = billingPath ? JSON.parse(fs.readFileSync(billingPath,'utf8')) : null;
if (billing && (billing.started_at!==workload.started_at || billing.ended_at!==workload.ended_at)) throw Error('Billing interval mismatch');
const traces = fs.readFileSync(tracePath,'utf8').split(/\r?\n/).flatMap(line => {
 const marker = line.indexOf('[OPERATION_TRACE]');
 if (marker>=0) line=line.slice(marker+'[OPERATION_TRACE]'.length).trim();
 try { const t=JSON.parse(line);return t.version===1 && typeof t.id==='string' ? [t] : []; } catch { return []; }
});
const byId = new Map(traces.map(t=>[t.id,t]));
const groups = new Map();
const children=new Map();
for(const trace of byId.values()) {
 const siblings=children.get(trace.parent) || [];siblings.push(trace);children.set(trace.parent,siblings);
}
// A nested AI generation is a completed operation of its own. Collapse nested spans
// of the same operation (queue -> campaign), while keeping different operations visible.
for (const root of byId.values()) {
 if(Date.parse(root.started_at)<from || Date.parse(root.started_at)+root.duration_ms>to)continue;
 if(byId.get(root.parent)?.operation===root.operation)continue;
 if (!(root.sample_rate>0 && root.sample_rate<=1)) throw Error('Invalid sample rate');
 const group=groups.get(root.operation)||[];
 const spans=[root];const visited=new Set([root.id]);
 for(const span of spans)for(const child of children.get(span.id)||[]) {
  if(child.operation!==root.operation || visited.has(child.id))continue;
  visited.add(child.id);spans.push(child);
 }
 group.push({root,children:spans});groups.set(root.operation,group);
}
const percentile = (values,p) => values.sort((a,b)=>a-b)[Math.max(0,Math.ceil(values.length*p)-1)] ?? null;
const operations = [...groups].map(([operation,runs]) => {
 const all=runs.flatMap(r=>r.children), durations=runs.map(r=>r.root.duration_ms);
 const completed=runs.reduce((n,r)=>n+r.children.filter(t=>t.operation===operation).reduce((n,t)=>n+t.completed_units,0)/r.root.sample_rate,0);
 const attempts=runs.reduce((n,r)=>n+1/r.root.sample_rate,0);
 const cost=billing?.operation_cost_usd?.[operation];
 if(cost!==undefined && (!Number.isFinite(cost)||cost<0))throw Error('Invalid allocated cost');
 return {operation,sampled_attempts:runs.length,estimated_attempts:attempts,estimated_completed_units:completed,
  failure_attempts:runs.filter(r=>r.children.some(t=>t.outcome==='failure')).length,
  p50_ms:percentile(durations,.5),p95_ms:percentile(durations,.95),p99_ms:percentile(durations,.99),
  estimated_completions_per_second:completed/((to-from)/1000),
  peak_observed_rss_bytes:Math.max(...all.map(t=>t.memory_peak_observed_bytes)),
  sampled_database_requests:all.reduce((n,t)=>n+(t.database_headers_calls||0),0),
  sampled_provider_requests:all.reduce((n,t)=>n+t.provider_headers_calls,0),
  sampled_declared_bytes:all.reduce((n,t)=>n+t.response_declared_bytes,0),
  sampled_retries:all.reduce((n,t)=>n+t.retries,0),
  oldest_observed_queue_ms:Math.max(0,...all.map(t=>t.queue_age_ms||0)),
  allocated_interval_cost_usd:cost??null,estimated_cost_per_completed_unit_usd:cost!==undefined&&completed>0?cost/completed:null};
});
console.log(JSON.stringify({started_at:workload.started_at,ended_at:workload.ended_at,operations,
 database_statement_deltas:workload.statements,
 limitations:['Interval correlation does not attribute individual SQL statements to requests.',
 'Sample-weighted completion and cost estimates require representative sampling; use rate 1 for acceptance intervals.',
 'Declared response bytes omit missing Content-Length and streaming bodies; RSS is an observed process high-water mark.',
 'No healthy-traffic or cost claim is valid with zero completed work.']},null,2));
