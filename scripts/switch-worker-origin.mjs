import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import pg from 'pg';
import { validateUsageAuditTarget } from './audit-database-usage.mjs';

const config = JSON.parse(await fs.readFile('config/deployment.json', 'utf8'));
const { connectionString } = validateUsageAuditTarget(process.env, config.databaseProject);
const old = 'https://tokkobeta.vercel.app', current = config.productionOrigin;
assert.equal(current, 'https://tokkosystem.vercel.app');
assert(['--apply','--preflight'].includes(process.argv[2]));
const db = new pg.Client({connectionString, ssl:{rejectUnauthorized:true},connectionTimeoutMillis:10000});
const signature = 'app_private.dispatch_tokko_worker(text,integer)';
const version = '20261204_008';
const snapshot = async () => ({
 jobs:(await db.query("SELECT jobid,jobname,command,active,schedule FROM cron.job WHERE jobname IN ('tokko-campaign-delivery','tokko-messaging-auto-tag','tokko-saved-data-workers') ORDER BY jobid")).rows,
 fn:(await db.query('SELECT pg_get_functiondef($1::regprocedure) AS def',[signature])).rows[0].def,
 url:(await db.query('SELECT worker_url FROM app_private.campaign_worker_configuration WHERE singleton')).rows[0].worker_url
});
try {
 await db.connect();
 const ledger=(await db.query('SELECT version FROM app_private.schema_migrations')).rows.map(row=>row.version);
 assert(ledger.includes('20261204_006'));
 const before=await snapshot();
 if (ledger.includes(version)) {
  assert(before.url.startsWith(current+'/') && before.jobs.length === 3);
  for (const job of before.jobs) {
   let effectiveCommand = job.command;
   if (ledger.includes('20261205_004')) {
    const routine = 'app_private.' + job.jobname.replaceAll('-', '_');
    assert.equal(job.command, 'SELECT * FROM ' + routine + '();');
    effectiveCommand = (await db.query('SELECT prosrc FROM pg_proc WHERE oid=$1::regprocedure',
     [routine + '()'])).rows[0].prosrc;
   }
   assert(effectiveCommand.includes(current+'/'));
  }
 } else {
  assert.equal(before.jobs.length,3);
  assert(before.jobs.every(job=>job.command.includes(old+'/api/cron/') && job.command.includes('dispatch_tokko_worker_if_available')));
  assert(before.fn.includes('tokkobeta[.]vercel[.]app'));
  assert.equal(before.url,old+'/api/cron/campaign-scheduled');
  await fs.mkdir('.vercel/backups',{recursive:true});
  await fs.writeFile('.vercel/backups/worker-origin-'+Date.now()+'.json',JSON.stringify(before),{flag:'wx'});
  const change=async()=>{
   await db.query("BEGIN; SET LOCAL lock_timeout='3s'; SET LOCAL statement_timeout='10s'");
   assert.deepEqual(await snapshot(),before);
   for(const job of before.jobs) await db.query('SELECT cron.alter_job($1,command:=$2)',[job.jobid,job.command.replaceAll(old,current)]);
   await db.query(before.fn.replace('tokkobeta[.]vercel[.]app','tokkosystem[.]vercel[.]app'));
   await db.query('UPDATE app_private.campaign_worker_configuration SET worker_url=$1 WHERE singleton',[before.url.replace(old,current)]);
   await db.query("UPDATE app_private.worker_dispatch_state SET url=replace(url,$1,$2) WHERE starts_with(url,$1||'/api/cron/')",[old,current]);
   await db.query('INSERT INTO app_private.schema_migrations(version,description) VALUES($1,$2)',[version,'Move active TOKKO worker endpoints to tokkosystem.vercel.app']);
   const after=await snapshot();
   assert.deepEqual(after.jobs,before.jobs.map(job=>({...job,command:job.command.replaceAll(old,current)})));
   assert.equal(after.url,before.url.replace(old,current));
   assert.equal(after.fn,before.fn.replace('tokkobeta[.]vercel[.]app','tokkosystem[.]vercel[.]app'));
  };
  await change(); await db.query('ROLLBACK'); assert.deepEqual(await snapshot(),before);
  if(process.argv[2]==='--apply'){ await change(); await db.query('COMMIT'); }
 }
 console.log('Verified worker URLs, three schedules and migration ledger:',process.argv[2]);
} catch(error){await db.query('ROLLBACK').catch(()=>{});console.error('Worker URL switch failed',error.code||error.name,error.stack?.match(/switch-worker-origin\.mjs:\d+/)?.[0]);process.exitCode=1;}
finally{await db.end();}
