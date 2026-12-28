// Offline only. No configuration, live clients, timers for scheduled work or credentials.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { automatic, decide, resumePaused } from './shards/automatic.mjs';
import { compactIdleIndex } from './shards/maintenance.mjs';
import { fingerprint } from './shards/worker.mjs';

const primary = { id: 'primary', project: 'a'.repeat(20), state: 'active', limitMB: 500, usedMB: 350 };
const db2 = { id: 'db2', project: 'b'.repeat(20), state: 'standby', limitMB: 500 };
const initial = { bound: true, installed: true, mode: 'disabled', layout: '', bytes: 350e6 };
const healthy = { version: 1, usedBytes: 10e6 };
const nodes = [{ ...primary, state: 'drain' }, { ...db2, state: 'active' }];
const registered = mode => ({ ...initial, mode, layout: fingerprint(nodes, mode) });
const result = (...rows) => ({ rows });

test('activation at 350 decimal MB, stable after compaction', () => {
    const low = { ...primary, usedMB: 349.999999 };
    assert.equal(decide(initial, low, [db2]).status, 'below-threshold');
    assert.deepEqual(decide(initial, primary, [db2]).nodes, nodes);
    for (const mode of ['directory', 'balance']) {
        assert.deepEqual(decide(registered(mode), low, [db2]).nodes,
            [{ ...nodes[0], usedMB: low.usedMB }, nodes[1]]);
    }
    assert.equal(db2.state, 'standby');
});

test('unbound, missing, drained or manually configured layouts are preserved', () => {
    for (const stores of [[], [db2,db2], [{ ...db2, state: 'drain' }], [{ ...db2, id: 'other' }]]) {
        assert.equal(decide(initial, primary, stores).status, 'check-layout');
    }
    for (const patch of [{ bound: false }, { installed: false }, { mode: 'growth' }, { mode: 'restore' },
        { mode: 'balance', layout: 'different' }, { mode: 'directory', layout: 'different' }]) {
        assert.equal(decide({ ...initial, ...patch }, primary, [db2]).nodes, undefined);
    }
});

test('only matching INACTIVE projects receive a restore request', async () => {
    const rejectCall = () => assert.fail('Unexpected request');
    assert.equal(await resumePaused(db2.project, undefined, rejectCall), 'management-access-required');
    await assert.rejects(resumePaused('invalid/path', 'mock', rejectCall), /Invalid project/);
    for (const [status, expected, ok] of [
        ['ACTIVE_HEALTHY','store-unavailable'], ['RESTORING','restoring'], ['RESTORE_FAILED','store-unavailable'],
        ['INACTIVE','restore-requested',true], ['INACTIVE','restore-failed',false]
    ]) {
        const calls = [];
        const send = async (url, options) => {
            assert.equal(options.redirect, 'error');
            assert.equal(options.headers.Authorization, 'Bearer mock');
            calls.push([url, options.method || 'GET']);
            return calls.length === 1 ? { ok: true, json: async () => ({ id: db2.project, status }) } : { ok };
        };
        assert.equal(await resumePaused(db2.project, 'mock', send), expected);
        const url = 'https://api.supabase.com/v1/projects/' + db2.project;
        assert.deepEqual(calls, status === 'INACTIVE' ? [[url,'GET'],[url+'/restore','POST']] : [[url,'GET']]);
    }
    assert.equal(await resumePaused(db2.project, 'mock', async () => ({ ok: false })), 'management-access-failed');
    for (const info of [{ id: primary.project }, { id: db2.project, ref: primary.project }]) {
        await assert.rejects(resumePaused(db2.project, 'mock', async () => ({
            ok: true, json: async () => ({ ...info, status: 'INACTIVE' })
        })), /binding/);
    }
});

test('capacity, outage and reader holds do not publish pointers', async () => {
    for (const [state, meta, expected] of [
        [{ ...initial, bytes: 475e6 }, healthy, 'capacity-hold'],
        [initial, { ...healthy, usedBytes: 420e6 }, 'capacity-hold'],
        [initial, null, 'management-access-required'],
        [initial, { ...healthy, version: 2 }, 'management-access-required'],
        [registered('balance'), healthy, 'verify-deployed-readers']
    ]) {
        const db = { query: async sql => {
            assert.match(sql, /^SELECT /);
            return sql.includes('shard_registry') ? result(state) : result();
        }};
        const ops = [];
        const rpc = async (_, op) => {
            ops.push(op);
            if (!meta) throw Error('offline');
            return meta;
        };
        assert.equal((await automatic(db, primary, [db2], { rpc })).status, expected);
        assert.deepEqual(ops, ['status']);
    }
});

test('a mismatched read-back leaves an expiring reservation without altering primary rows', async () => {
    const state = { ...registered('balance'), restricted: [], contacts_done: false, failures_done: true };
    const writes = [], ops = [];
    const db = { query: async sql => {
        if (sql.includes('FROM app_private.shard_progress')) return result(state);
        if (sql.includes('FROM public.contacts')) return result({
            page_id: 'page', contact_id: 'id', psid: 'test', campaign_id: null, value: [{ hour: 4 }]
        });
        if (!sql.startsWith('SELECT ')) writes.push(sql);
        return result();
    }};
    const rpc = async (_, op) => {
        ops.push(op);
        if (op === 'status') return healthy;
        if (op === 'store') return 1;
        if (op === 'verify') return [];
        throw Error('Unexpected operation');
    };
    await assert.rejects(automatic(db, primary, [db2], { rpc, ready: primary.project, cycles: 1 }), /Verification/);
    assert.deepEqual(ops, ['status','store','verify']);
    assert.equal(writes.length, 1);
    assert.match(writes[0], /^INSERT INTO app_private\.shard_retired/);
});

test('maintenance only rebuilds one approved empty-table index with headroom', async () => {
    const index = { parent: 'campaign_recipients', relname: 'campaign_recipients_pkey', bytes: 5e6 };
    const exercise = async ({ busy = false, bytes = 373e6, populated = false, valid = true } = {}) => {
        const writes = [];
        const db = { query: async sql => {
            if (sql.includes('pg_database_size')) return result({ busy, bytes });
            if (sql.includes('pg_relation_size')) return result({ ...index, relname: 'other' }, index, index);
            if (sql.startsWith('SELECT 1')) return populated ? result({}) : result();
            if (sql.includes('AS valid')) return result({ valid });
            writes.push(sql);
            return result();
        }};
        const status = await compactIdleIndex(db, 500);
        return { writes, status };
    };
    for (const options of [{ busy: true }, { bytes: 349e6 }, { bytes: 475e6 }, { populated: true }]) {
        assert.deepEqual((await exercise(options)).writes, []);
    }
    assert.deepEqual(await exercise(), { writes: ['REINDEX INDEX CONCURRENTLY public.'+index.relname], status: index.relname });
    await assert.rejects(exercise({ valid: false }), /verification failed/);
});
