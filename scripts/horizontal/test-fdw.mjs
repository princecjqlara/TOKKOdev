// A disposable, loopback-only PostgreSQL cluster. No app env or provider calls.
import pg from 'pg';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { ownerCommands,upgradeInactiveOwner } from './owner-upgrade.mjs';
import { moveBucket } from './move.mjs';
import { checkVolume } from './volume-fixture.mjs';
const sql=name=>readFileSync(new URL('../../database/horizontal/'+name+'.sql',import.meta.url),'utf8');
const split=name=>sql(name).split('-- COORDINATOR ONLY');
const [ownerLink,coordLink]=split('link');
const config={host:'127.0.0.1',port:55838,ssl:false,user:'postgres',
    password:readFileSync(process.argv[2],'utf8').trim(),connectionTimeoutMillis:4000};
const connections=[];
async function connect(database){
    const db=new pg.Client({...config,database});
    await db.connect();
    connections.push(db);
    await db.query("SET statement_timeout='15s'");
    return db;
}
const prefix='synthetic_'+randomBytes(6).toString('hex');
const created=[];
const secret=randomBytes(32).toString('hex');
const page='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', campaign='cccccccc-cccc-cccc-cccc-cccccccccccc';
const admin=await connect('postgres');
let step='preflight';
try{
    const roles=['anon','authenticated','service_role','tokko_horizontal_link'];
    assert.equal((await admin.query('SELECT FROM pg_roles WHERE rolname=ANY($1)',[roles])).rowCount,0,
        'Use a fresh isolated test cluster');
    for(const name of roles.slice(0,3)){
        await admin.query('CREATE ROLE '+name);
        created.push('ROLE '+name);
    }
    const nodes=[];
    for(const kind of ['primary','db2']){
        step='install '+kind;
        const name=prefix+'_'+kind;
        await admin.query('CREATE DATABASE '+name);
        created.push('DATABASE '+name);
        const db=await connect(name);
        nodes.push(db);
        for(const f of ['bootstrap','relations','store','queue']){
            await db.query(split(f)[0]);
        }
        if(kind==='db2'){
            await db.query(`CREATE SCHEMA tokko_store;
                CREATE TABLE tokko_store.identity AS SELECT 'db2' node,1 version,'loqtapnuzakkpadpdpqn' project;
                CREATE TABLE tokko_store.schema_migrations AS SELECT '20261228_006'::text version;
                CREATE TABLE horizontal.schema_migrations(version text PRIMARY KEY);
                INSERT INTO horizontal.schema_migrations VALUES('20261229_001');`);
            await db.query('BEGIN;'+upgradeInactiveOwner()+'ROLLBACK;');
            await db.query('BEGIN;'+upgradeInactiveOwner()+'COMMIT;');
            await assert.rejects(db.query('BEGIN;'+upgradeInactiveOwner()),/Inactive owner baseline/);
            await db.query('ROLLBACK');
        }else await db.query(ownerCommands());
        await db.query('INSERT INTO horizontal.buckets SELECT b,1,true FROM generate_series(0,4095)b WHERE b%2=$1',[nodes.length-1]);
        await db.query("SELECT set_config('tokko.horizontal_link_secret',$1,false)",[secret]);
    }
    const [main,peer]=nodes;
    step='grant remote privileges';
    await peer.query(ownerLink.replace('ON DATABASE postgres','ON DATABASE '+prefix+'_db2'));
    created.splice(3,0,'ROLE tokko_horizontal_link');
    step='import real foreign views';
    await main.query('CREATE EXTENSION postgres_fdw; CREATE SCHEMA app_private; CREATE SERVER tokko_horizontal_store FOREIGN DATA WRAPPER postgres_fdw '+
        "OPTIONS(host '127.0.0.1',port '55838',dbname '"+prefix+"_db2',updatable 'false',truncatable 'false',keep_connections 'false')");
    await main.query("CREATE USER MAPPING FOR CURRENT_USER SERVER tokko_horizontal_store OPTIONS(user 'tokko_horizontal_link',password '"+secret+"')");
    await main.query(coordLink.slice(coordLink.indexOf('CREATE SCHEMA horizontal_peer')));
    step='coordinator';
    await main.query(`CREATE TABLE public.pages(id uuid PRIMARY KEY,campaign_delivery_owner uuid,
            campaign_delivery_lease_until timestamptz,campaign_delivery_cooldown_until timestamptz);
        CREATE TABLE public.campaigns(id uuid PRIMARY KEY,page_id uuid,status text,next_attempt_at timestamptz,
            is_loop boolean,loop_status text,recurrence text DEFAULT 'none',sent_count int DEFAULT 0,
            failed_count int DEFAULT 0,failure_counts jsonb DEFAULT '{}',updated_at timestamptz);
        CREATE FUNCTION app_private.classify_delivery_failure(text) RETURNS text LANGUAGE sql AS $$ SELECT 'unknown'::text $$;
        INSERT INTO public.pages VALUES('${page}',gen_random_uuid(),now()+interval '10 minutes',NULL);
        INSERT INTO public.campaigns VALUES('${campaign}','${page}','sending',NULL,false,'stopped');`);
    await main.query(sql('coordinator')+sql('compat')+sql('write-coordinator')+sql('recipient-coordinator')
        +split('claims')[1]+split('mutations')[1]);
    const migration=readFileSync(new URL('../../database/migration_bulk_recipient_guard.sql',import.meta.url),'utf8');
    await main.query(`CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
        CREATE TABLE horizontal.routing_migrations(version text PRIMARY KEY);
        INSERT INTO app_private.schema_migrations VALUES('20261230_004','fixture');
        INSERT INTO horizontal.routing_migrations VALUES('20261229_013');`);
    await main.query('BEGIN;'+migration+'ROLLBACK;');
    await main.query('BEGIN;'+migration+'COMMIT;');
    await main.query(`INSERT INTO horizontal.owners(bucket,node,epoch,state)
        SELECT b,CASE WHEN b%2=1 THEN 'db2' ELSE 'primary' END,1,'ready' FROM generate_series(0,4095)b`);
    step='sync and editing';
    const inputs=Array.from({length:100},(_,i)=>({page_id:page,psid:'synthetic-'+i,name:'test'}));
    const sync=()=>main.query("SELECT public.tokko_horizontal_upsert_contacts($1,$2,false)",[page,JSON.stringify(inputs)]);
    await main.query('SET ROLE service_role');
    await sync();
    await sync();
    const contacts=(await main.query("UPDATE public.contacts SET name='edited' RETURNING id AS contact_id")).rows;
    assert.equal(contacts.length,100);
    await main.query('RESET ROLE');
    const sizes=await Promise.all(nodes.map(async db=>(await db.query("SELECT FROM horizontal.contacts WHERE name='edited'")).rowCount));
    assert.equal(sizes[0]+sizes[1],100);
    assert(sizes.every(n=>n>0));
    step='transaction rollback';
    await main.query("BEGIN; UPDATE public.contacts SET name='uncommitted'; ROLLBACK");
    assert.equal((await main.query("SELECT FROM public.contacts WHERE name='edited'")).rowCount,100);
    step='enqueue';
    const enqueue=async()=> (await main.query("SELECT horizontal.route_recipients($1,NULL,$2,'enqueue') n",[campaign,JSON.stringify(contacts)])).rows[0].n;
    assert.equal(await enqueue(),100);
    assert.equal(await enqueue(),0);
    step='move queued contacts to DB2, resync without recreation';
    const coordinator=await connect(prefix+'_primary');
    const {bucket}= (await main.query('SELECT bucket FROM horizontal.contacts GROUP BY bucket ORDER BY count(*) DESC LIMIT 1')).rows[0];
    await moveBucket(coordinator,new Map([['primary',main],['db2',peer]]),{bucket,node:'primary',epoch:1,destination:'db2'});
    await sync();
    assert.equal((await main.query('SELECT FROM horizontal.contacts WHERE bucket=$1',[bucket])).rowCount,0);
    assert.equal((await main.query('SELECT FROM public.contacts')).rowCount,100);
    assert.equal((await main.query('SELECT FROM public.campaign_recipients')).rowCount,100);
    assert.equal(await enqueue(),0);
    step='concurrent claims';
    const worker=await connect(prefix+'_primary');
    const {campaign_delivery_owner:lease}=(await main.query('SELECT campaign_delivery_owner FROM public.pages WHERE id=$1',[page])).rows[0];
    const claim=async db=>(await db.query('SELECT public.tokko_horizontal_claim_campaign_slice($1,$2,50,NULL,false) AS result',[campaign,lease])).rows[0].result.batch;
    const batches=await Promise.all([main,worker].map(async db=>{
        for(let retry=0;;retry++)try{return await claim(db)}catch(e){if(e.code!=='40001'||retry>=2)throw e;}
    }));
    assert.equal(new Set(batches.flat().map(r=>r.contact_id)).size,100);
    assert(batches.every(b=>b.length===50&&new Set(b.map(r=>r.claim_token)).size===1));
    step='concurrent first sends on the same claims';
    for(const batch of batches){
        const keys=batch.map(({contact_id})=>{
            const recipient=contact_id.replaceAll('-','').repeat(2);
            return {recipient,message:recipient};
        });
        const attempts=await Promise.allSettled([main,worker].map(db=>db.query(
            'SELECT public.tokko_horizontal_check_dispatch_once($1,$2,$3,$4,$5,gen_random_uuid()) AS ok',
            [campaign,lease,batch[0].claim_token,batch.map(r=>r.contact_id),JSON.stringify(keys)])));
        for(const attempt of attempts) if(attempt.status==='rejected' && attempt.reason.code!=='TKDUP') throw attempt.reason;
        assert.equal(attempts.filter(r=>r.status==='fulfilled' && r.value.rows[0].ok===true).length,1);
        assert.equal(attempts.filter(r=>r.status==='rejected' && r.reason.code==='TKDUP').length,1);
    }
    assert.equal((await main.query('SELECT FROM horizontal.dispatch_holds')).rowCount,100);
    step='release and rollback';
    await main.query('BEGIN');
    for(const batch of batches){
        const {n}=(await main.query('SELECT public.tokko_horizontal_release_campaign_claims($1,$2,$3) AS n',
            [campaign,batch[0].claim_token,batch.map(r=>r.contact_id)])).rows[0];
        assert.equal(n,batch.length);
    }
    assert.equal((await main.query('SELECT FROM horizontal.dispatch_holds')).rowCount,0);
    assert.equal((await main.query('SELECT FROM app_private.bulk_deliveries')).rowCount,0);
    await main.query('ROLLBACK');
    assert.equal((await main.query('SELECT FROM horizontal.dispatch_holds')).rowCount,100);
    step='retry receipts';
    for(const batch of batches){
        const results=batch.map(({contact_id},i)=>({contact_id,success:i!==0}));
        for(let i=0;i<2;i++)await main.query('SELECT public.finish_campaign_recipient_batch($1,$2,$3)',
            [campaign,batch[0].claim_token,JSON.stringify(results)]);
    }
    assert.equal((await main.query('SELECT FROM public.campaigns WHERE sent_count=98 AND failed_count=2')).rowCount,1);
    assert.equal((await main.query('SELECT FROM app_private.bulk_deliveries WHERE finalized_at IS NOT NULL')).rowCount,100);
    assert.equal((await main.query('SELECT FROM public.campaign_recipients')).rowCount,0);
    assert.equal((await main.query('SELECT FROM horizontal.dispatch_holds')).rowCount,0);
    assert.equal((await main.query('SELECT FROM public.campaign_delivery_failures WHERE attempt_count=1')).rowCount,2);
    console.log('PASS real PostgreSQL FDW, owner counts',sizes,'sync, changes, rollback, two concurrent claimers, replay-safe accounting');
    if(process.argv.includes('--volume')){
        step='synthetic volume';
        await checkVolume(main,peer,coordinator);
    }
}catch(e){
    console.error('Failed',step,e.code,e.message.replaceAll(secret,'[redacted]'),e.where?.split('\n').filter(x=>x.includes('function ')).slice(-3));
    process.exitCode=1;
}finally{
    await Promise.all(connections.slice(1).map(db=>db.end()));
    // DROP DATABASE forces a checkpoint. Give a slow local disk time to
    // flush it after all test clients have disconnected.
    await admin.query("SET statement_timeout='180s'");
    for(const object of created.reverse())await admin.query('DROP '+object);
    await admin.end();
}
