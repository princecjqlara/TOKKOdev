import { createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { destination, placementKey, PRIMARY, winner } from '../../src/lib/shards/placement.mjs';
import { pointer, reference, shardRpc } from '../../src/lib/shards/transport.mjs';

export async function transaction(db, callback, rollback = false) {
    await db.query('BEGIN');
    try {
        await db.query("SET LOCAL lock_timeout='750ms'");
        await db.query("SET LOCAL statement_timeout='15s'");
        const value = await callback();
        await db.query(rollback ? 'ROLLBACK' : 'COMMIT');
        return value;
    } catch (error) {
        await db.query('ROLLBACK').catch(() => {});
        throw error;
    }
}

export function fingerprint(nodes, mode) {
    const layout = nodes.map(n => [n.id,n.project,n.state,n.limitMB]).sort((a,b) => a[0].localeCompare(b[0]));
    return createHash('sha256').update(JSON.stringify([mode,layout])).digest('hex');
}

// Layout changes are explicit. A stale worker cannot reactivate an earlier layout.
export async function register(db, nodes, mode, { expectedLayout } = {}) {
    if (!['growth','balance','restore','directory'].includes(mode) || !nodes.every(n => n.healthy)) throw Error('Invalid layout');
    const layout = fingerprint(nodes, mode);
    return transaction(db, async () => {
        const state = (await db.query('SELECT * FROM app_private.shard_progress FOR UPDATE')).rows[0];
        if (expectedLayout !== undefined && (state.layout !== expectedLayout ||
            !['disabled','directory'].includes(state.mode))) throw Error('Layout changed');
        const known = (await db.query('SELECT node,project FROM app_private.shard_registry')).rows;
        for (const item of known) {
            if (!nodes.some(n => n.id === item.node && n.project === item.project)) throw Error('Missing or replaced store');
        }
        for (const n of nodes.filter(n => n.id !== PRIMARY)) {
            await db.query('INSERT INTO app_private.shard_registry(node,project) VALUES($1,$2) ON CONFLICT(node) DO NOTHING',
                [n.id,n.project]);
        }
        if (layout === state.layout) return false;
        await db.query(`INSERT INTO app_private.shard_split_pages(page_id)
            SELECT page_id FROM public.contacts GROUP BY page_id HAVING count(*)>=10000 ON CONFLICT DO NOTHING`);
        const indexing = mode==='balance' || mode==='directory';
        if (!indexing) {
            await db.query('DELETE FROM app_private.shard_directory');
            await db.query('DELETE FROM app_private.shard_dirty');
        }
        // Drain pre-registration writers before the first contact index can be published.
        // A 750 ms lock timeout aborts this layout change if the table is busy.
        if (indexing) await db.query('LOCK TABLE public.contacts IN SHARE MODE');
        await db.query(`UPDATE app_private.shard_progress SET layout=$1, generation=generation+1,contacts_after=NULL,
            indexing=$3,mode=$4,
            next_size_check=now()+interval '1 day',
            failure_campaign=NULL,failure_after=NULL,contacts_done=$2,failures_done=$2`, [layout,mode==='growth'||mode==='directory',indexing,mode]);
        return true;
    });
}

const contacts = `SELECT c.id AS contact_id, c.page_id, c.psid, c.best_contact_hours AS value,
    NULL::uuid AS campaign_id, s.page_id IS NOT NULL AS split
    FROM public.contacts c LEFT JOIN app_private.shard_split_pages s ON s.page_id=c.page_id`;
const failures = `SELECT c.id AS contact_id,c.page_id,c.psid,f.diagnostic AS value,f.campaign_id,s.page_id IS NOT NULL AS split
    FROM public.campaign_delivery_failures f JOIN public.contacts c ON c.id=f.contact_id
    JOIN public.campaigns a ON a.id=f.campaign_id AND a.page_id=c.page_id
    LEFT JOIN app_private.shard_split_pages s ON s.page_id=c.page_id`;

async function snapshot(db, state, limit) {
    const jobs = (await db.query('SELECT * FROM app_private.shard_pending ORDER BY id LIMIT $1',[limit])).rows;
    const batches = [];
    // Fresh changes and historical migration have separate bounded budgets.
    if (jobs.length) {
        const tasks = JSON.stringify(jobs);
        for (const [source,condition] of [[contacts,'j.campaign_id IS NULL'],[failures,'j.campaign_id=r.campaign_id']]) {
            const result = await db.query(`SELECT DISTINCT ON (x.contact_id,x.campaign_id) x.* FROM (
                SELECT r.*, j.is_new,j.prior_node,j.id AS job FROM (${source}) r
                JOIN jsonb_to_recordset($1::jsonb) AS j(id bigint,contact_id uuid,campaign_id uuid,is_new boolean,prior_node text)
                ON j.contact_id=r.contact_id AND ${condition}
                ) x ORDER BY x.contact_id,x.campaign_id,x.job`, [tasks]);
            batches.push(...result.rows);
        }
    }
    if (!state.contacts_done) {
        const result = await db.query(contacts + ' WHERE ($1::uuid IS NULL OR c.id>$1) ORDER BY c.id LIMIT $2',
            [state.contacts_after,limit]);
        state.contacts_after = result.rows.at(-1)?.contact_id ?? state.contacts_after;
        state.contacts_done = result.rows.length < limit;
        batches.push(...result.rows);
    }
    if (!state.failures_done) {
        const result = await db.query(failures + ` WHERE ($1::uuid IS NULL OR (f.campaign_id,f.contact_id)>($1,$2))
            ORDER BY f.campaign_id,f.contact_id LIMIT $3`, [state.failure_campaign,state.failure_after,limit]);
        state.failure_campaign = result.rows.at(-1)?.campaign_id ?? state.failure_campaign;
        state.failure_after = result.rows.at(-1)?.contact_id ?? state.failure_after;
        state.failures_done = result.rows.length < limit;
        batches.push(...result.rows);
    }
    const unique = new Map();
    for (const row of batches) {
        const key = row.contact_id + '/' + row.campaign_id;
        if (!unique.has(key)) unique.set(key,row);
    }
    return { rows:[...unique.values()], jobs:jobs.map(j => j.id) };
}

export function plan(rows, nodes, mode) {
    const moves = [];
    const owners = new Map();
    for (const row of rows) {
        const kind = row.campaign_id ? 'failure' : 'hours';
        const ref = reference(row.value,kind);
        if (!ref && (kind === 'hours' ? !Array.isArray(row.value) || !row.value.length :
            !row.value || typeof row.value.kind !== 'string')) continue;
        const key = placementKey(row.page_id, row.psid, row.split);
        if (!owners.has(key)) owners.set(key,winner(key,nodes));
        const current = ref?.node ?? PRIMARY;
        const pinned = mode === 'growth' && row.prior_node;
        const target = destination({ current, preferred:pinned || owners.get(key), mode,
            isNew:Boolean(row.is_new || pinned), nodes });
        if (current === target) continue;
        const token = target === PRIMARY ? null : randomBytes(16).toString('base64url');
        moves.push({ page_id:row.page_id,contact_id:row.contact_id,campaign_id:row.campaign_id,
            kind,ref,current,target,token,previous:row.value,body:row.value });
    }
    return moves;
}

function group(items, key) {
    const groups = new Map();
    for (const item of items) {
        const id = key(item);
        if (!groups.has(id)) groups.set(id,[]);
        groups.get(id).push(item);
    }
    return [...groups.values()].flatMap(list => {
        const batches = [];
        for (let i=0;i<list.length;i+=100) batches.push(list.slice(i,i+100));
        return batches;
    });
}

async function copyAndVerify(moves, nodes, rpc) {
    const node = id => nodes.find(n => n.id === id);
    for (const batch of group(moves.filter(m => m.ref),m => m.current)) {
        const first = batch[0];
        const source = await rpc(node(first.current),'verify',{ p_tokens:batch.map(m => m.ref.token) });
        if (source.length !== batch.length) throw Error('Source missing');
        for (const m of batch) {
            const record = source.find(r => r.token === m.ref.token);
            if (!record || record.contact_id !== m.contact_id || record.page_id !== m.page_id ||
                record.campaign_id !== m.campaign_id || (m.campaign_id ?
                    record.body?.kind !== m.previous.kind || '_tokko' in record.body : !Array.isArray(record.body))) {
                throw Error('Source mismatch');
            }
            m.body = record.body;
        }
    }
    for (const batch of group(moves.filter(m => m.token),m => m.target)) {
        const first = batch[0];
        const items = batch.map(({token,page_id,contact_id,campaign_id,body}) => ({token,page_id,contact_id,campaign_id,body}));
        const target = node(first.target);
        if (await rpc(target,'store',{p_items:items}) !== items.length) throw Error('Incomplete copy');
        const read = await rpc(target,'verify',{ p_tokens:items.map(i => i.token) });
        if (read.length !== items.length || !items.every(item => isDeepStrictEqual(item, read.find(r => r.token===item.token)))) {
            throw Error('Verification failed');
        }
    }
    for (const m of moves) m.replacement = m.token ? pointer(m.target,m.token,m.kind,m.body) : m.body;
}

async function publish(db, moves, state, jobs) {
    return transaction(db,async () => {
        const locked = await db.query('SELECT generation FROM app_private.shard_progress WHERE generation=$1 FOR UPDATE',[state.generation]);
        if (!locked.rows.length) throw Error('Competing worker');
        await db.query("SET LOCAL tokko.shard_move='on'");
        let applied = 0;
        const changes = JSON.stringify(moves);
        const input = 'jsonb_to_recordset($1::jsonb) AS m(page_id uuid,contact_id uuid,campaign_id uuid,previous jsonb,replacement jsonb,target text,token text)';
        for (const update of [
            `UPDATE public.contacts c SET best_contact_hours=m.replacement FROM ${input}
                WHERE m.campaign_id IS NULL AND c.id=m.contact_id AND c.page_id=m.page_id AND c.best_contact_hours=m.previous`,
            `UPDATE public.campaign_delivery_failures f SET diagnostic=m.replacement FROM ${input}
                WHERE f.campaign_id=m.campaign_id AND f.contact_id=m.contact_id AND f.diagnostic=m.previous
                AND EXISTS(SELECT FROM public.campaigns a WHERE a.id=f.campaign_id AND a.page_id=m.page_id)
                AND EXISTS(SELECT FROM public.contacts c WHERE c.id=f.contact_id AND c.page_id=m.page_id)`
        ]) {
            const result = await db.query(update+' RETURNING m.target,m.token',[changes]);
            applied += result.rows.length;
            // Unpublished reservations expire even after a crash, a lost CAS, or an interrupted transfer.
            const live = result.rows.filter(r => r.token);
            if (live.length) {
                const released = await db.query(`DELETE FROM app_private.shard_retired r USING
                    jsonb_to_recordset($1::jsonb) AS v(target text,token text)
                    WHERE r.node=v.target AND r.token=v.token AND r.eligible_at>now() RETURNING r.token`,[JSON.stringify(live)]);
                if (released.rows.length !== live.length) throw Error('Expired reservation');
            }
        }
        if (jobs.length) await db.query('DELETE FROM app_private.shard_pending WHERE id=ANY($1::bigint[])',[jobs]);
        await db.query(`UPDATE app_private.shard_progress SET generation=generation+1,last_run=now(),moved=moved+$1,
            contacts_after=$2,failure_campaign=$3,failure_after=$4,contacts_done=$5,failures_done=$6`,
            [applied,state.contacts_after,state.failure_campaign,state.failure_after,state.contacts_done,state.failures_done]);
        return applied;
    });
}

// Use different admission and recovery thresholds. Transient latency or an outage
// suspends work instead of remapping a database whose records cannot be checked.
export async function refreshPlacement(db, nodes, mode) {
    const state = (await db.query('SELECT *,next_size_check<=now() AS check_size FROM app_private.shard_progress')).rows[0];
    if (state.layout !== fingerprint(nodes,mode)) throw Error('Register layout first');
    if (!nodes.every(n => n.healthy && Number.isFinite(n.usedMB))) throw Error('Health check required');
    if (mode==='restore' && nodes.some(n=>n.id===PRIMARY && n.usedMB>=n.limitMB*0.90)) {
        throw Error('Insufficient primary headroom');
    }
    if (mode === 'restore') return { state,nodes };
    const restricted = nodes.filter(n => n.state==='active' &&
        n.usedMB >= n.limitMB*(state.restricted.includes(n.id) ? 0.75 : 0.85)).map(n => n.id).sort();
    const available = nodes.map(n => restricted.includes(n.id) ? {...n,state:'drain'} : n);
    if (!available.some(n => n.state==='active')) throw Error('No capacity for additional work');
    if (!state.check_size && isDeepStrictEqual(restricted,state.restricted)) return { state,nodes:available };
    return transaction(db,async () => {
        const added = state.check_size ? (await db.query(`INSERT INTO app_private.shard_split_pages(page_id)
            SELECT page_id FROM public.contacts GROUP BY page_id HAVING count(*)>=10000
            ON CONFLICT DO NOTHING RETURNING page_id`)).rows.length : 0;
        const scan = mode==='balance' && (added>0 || !isDeepStrictEqual(restricted,state.restricted));
        if (added && (mode==='balance'||mode==='directory')) await db.query('LOCK TABLE public.contacts IN SHARE MODE');
        const fresh = (await db.query(`UPDATE app_private.shard_progress SET restricted=$1,
            next_size_check=CASE WHEN next_size_check<=now() THEN now()+interval '1 day' ELSE next_size_check END,
            contacts_after=CASE WHEN $2 THEN NULL ELSE contacts_after END,
            failure_campaign=CASE WHEN $2 THEN NULL ELSE failure_campaign END,
            failure_after=CASE WHEN $2 THEN NULL ELSE failure_after END,
            contacts_done=contacts_done AND NOT $2, failures_done=failures_done AND NOT $2,
            generation=generation+1 WHERE generation=$3 RETURNING *`,[restricted,scan,state.generation])).rows[0];
        if (!fresh) throw Error('Competing worker');
        return { state:fresh,nodes:available };
    });
}

export async function step(db, nodes, mode, rpc=shardRpc, limit=50) {
    if (!Number.isInteger(limit) || limit<1 || limit>100) throw Error('Invalid limit');
    const { state, nodes:eligible } = await refreshPlacement(db,nodes,mode);
    const { rows,jobs } = await snapshot(db,state,limit);
    const moves = plan(rows,eligible,mode);
    const reservations = moves.filter(m => m.token).map(m => ({node:m.target,token:m.token}));
    if (reservations.length) await db.query(`INSERT INTO app_private.shard_retired(node,token,eligible_at)
        SELECT node,token,now()+interval '7 days' FROM jsonb_to_recordset($1::jsonb) v(node text,token text)`,
        [JSON.stringify(reservations)]);
    // Never hold a transaction or lock on business records across a network request.
    await copyAndVerify(moves,nodes,rpc);
    const moved = await publish(db,moves,state,jobs);
    return { scanned:rows.length, moved, superseded:moves.length-moved,
        idle:state.contacts_done && state.failures_done && jobs.length<limit };
}

export async function collect(db,nodes,rpc=shardRpc) {
    const due = (await db.query(`SELECT node,token FROM app_private.shard_retired
        WHERE eligible_at<=now() ORDER BY eligible_at LIMIT 100`)).rows;
    for (const batch of group(due,m => m.node)) {
        const target = nodes.find(n => n.id === batch[0].node);
        const tokens = batch.map(m => m.token);
        const removed = await rpc(target,'retire',{p_tokens:tokens});
        if (!Number.isInteger(removed) || removed<0 || removed>tokens.length) throw Error('Unexpected response');
        await db.query('DELETE FROM app_private.shard_retired WHERE node=$1 AND token=ANY($2::text[]) AND eligible_at<=now()',
            [target.id,tokens]);
    }
    return due.length;
}
