// Run with an isolated embedded-postgres installation. No hosted connection is accepted.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(resolve(process.argv[2] || '.', 'package.json'));
const { default: EmbeddedPostgres } = await import(pathToFileURL(require.resolve('embedded-postgres')));
const cluster = new EmbeddedPostgres({
    databaseDir: await mkdtemp(join(tmpdir(), 'tokko-traversal-')), port: 55439,
    password: randomBytes(32).toString('hex'), persistent: false,
    postgresFlags: ['-c', 'listen_addresses=127.0.0.1'], onLog() {}
});
const clients = [];
try {
    await cluster.initialise();
    await cluster.start();
    for (let i = 0; i < 12; i++) {
        const client = cluster.getPgClient('postgres', '127.0.0.1');
        await client.connect();
        clients.push(client);
    }
    const db = clients[0];
    await db.query(`CREATE TABLE contacts AS SELECT md5(i::text)::uuid id,
        CASE WHEN i%5=0 THEN 2 ELSE 1 END page_id,
        CASE WHEN i%101=0 THEN 'Ñora ' ELSE 'Contact ' END||i AS name,
        timestamp '2026-10-01' + (i/13)*interval '1 second' last_inbound_at,
        timestamp '2026-10-05' updated_at, i::text psid, repeat(md5(i::text),6) profile_pic
        FROM generate_series(1,280000) i;
        CREATE INDEX ON contacts(page_id,last_inbound_at DESC); ANALYZE contacts`);
    const offset = 100000, size = 1000;
    const where = "page_id=1 AND last_inbound_at BETWEEN '2026-10-01' AND '2026-10-08' AND psid<>''";
    for (const direction of ['ASC', 'DESC']) {
        const order = ' ORDER BY last_inbound_at ' + direction + ',id';
        const bound = (await db.query('SELECT last_inbound_at::text stamp,id FROM contacts WHERE ' +
            where + order + ' OFFSET $1 LIMIT 1', [offset-1])).rows[0];
        const baseline = 'SELECT * FROM contacts WHERE ' + where + order + ' OFFSET $1 LIMIT $2';
        const op = direction === 'ASC' ? '>' : '<';
        const candidate = 'SELECT id,name,last_inbound_at,updated_at FROM contacts WHERE ' + where +
            ' AND last_inbound_at ' + op + '= $1 AND (last_inbound_at ' + op +
            ' $1 OR (last_inbound_at=$1 AND id>$2))' + order + ' LIMIT $3';
        const queries = [[baseline,[offset,size]], [candidate,[bound.stamp,bound.id,size]]];
        // Compare complete walks with one ordered read, including ties spanning page boundaries.
        for (const pattern of ['%', '%1%', '%Ñ%', '%missing%']) {
            const filtered = where + ' AND name ILIKE $1';
            const expected = (await db.query('SELECT id FROM contacts WHERE ' + filtered + order, [pattern])).rows;
            const actual = [];
            let cursor;
            do {
                const seek = cursor ? ' AND last_inbound_at ' + op + '= $2 AND (last_inbound_at ' + op +
                    ' $2 OR (last_inbound_at=$2 AND id>$3))' : '';
                const args = cursor ? [pattern,cursor.stamp,cursor.id] : [pattern];
                const batch = (await db.query('SELECT id,last_inbound_at::text stamp FROM contacts WHERE ' +
                    filtered + seek + order + ' LIMIT 1000', args)).rows;
                actual.push(...batch.map(row=>row.id));
                cursor = batch.length === size ? batch.at(-1) : null;
            } while (cursor);
            assert.deepEqual(actual, expected.map(row=>row.id));
        }
        const [oldRows,newRows] = await Promise.all(queries.map(([q,args],i) => clients[i].query(q,args).then(r=>r.rows)));
        assert.deepEqual(newRows,oldRows.map(({id,name,last_inbound_at,updated_at}) => ({id,name,last_inbound_at,updated_at})));
        for (const concurrency of [1,4,12]) {
            const times = [[],[]], elapsed = [0,0];
            for (let round=0; round<12; round++) {
                for (const variant of [round%2,1-round%2]) {
                    const start = performance.now();
                    await Promise.all(clients.slice(0,concurrency).map(async client => {
                        const begin = performance.now();
                        await client.query(...queries[variant]);
                        times[variant].push(performance.now()-begin);
                    }));
                    elapsed[variant] += performance.now()-start;
                }
            }
            for (const [variant,samples] of times.entries()) {
                samples.sort((a,b)=>a-b);
                const percentile = p => Math.round(samples[Math.ceil(samples.length*p)-1]*10)/10;
                console.log(JSON.stringify({direction,concurrency,variant: variant?'cursor':'offset',
                    samples:samples.length,p50_ms:percentile(.5),p95_ms:percentile(.95),p99_ms:percentile(.99),
                    reads_per_second:Math.round(samples.length*1000/elapsed[variant]),
                    json_bytes:Buffer.byteLength(JSON.stringify(variant?newRows:oldRows))}));
            }
        }
    }
} finally {
    await Promise.all(clients.map(client=>client.end()));
    await cluster.stop();
}
