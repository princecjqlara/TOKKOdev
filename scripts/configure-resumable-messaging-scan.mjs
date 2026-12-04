// Additive schema backup and rollback rehearsal. No worker invocation or customer-row export.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import pg from 'pg';
import { createHash } from 'node:crypto';
import { validateUsageAuditTarget } from './audit-database-usage.mjs';
const args=process.argv.slice(2);
assert(args.length===3 && ['--preflight','--apply'].includes(args[0]) && args[1]==='--expected-project');
const project=args[2], apply=args[0]==='--apply';
const metadata=JSON.parse(await fs.readFile('config/deployment.json','utf8'));
assert.equal(project,metadata.databaseProject);
const {connectionString}=validateUsageAuditTarget(process.env,project);
const db=new pg.Client({connectionString,ssl:{rejectUnauthorized:true},connectionTimeoutMillis:10000,query_timeout:15000});
const version='20261204_007';
const source=await fs.readFile('database/migration_resumable_messaging_scan.sql','utf8');
const sql=source.replace(/^BEGIN;\s*$/gm,'').replace(/^COMMIT;\s*$/gm,'');
const signatures=['public.claim_messaging_auto_tag_page(uuid,uuid)','public.record_tokko_inquiry_events(uuid,uuid,jsonb,boolean)'];
const report={project,mode:apply?'apply':'preflight',passed:false,rollback_verified:false,applied:false,worker_invocations:0};
const schema = async () => (await db.query(`SELECT oid::regprocedure::text signature,pg_get_functiondef(oid) definition
 FROM pg_proc WHERE oid=ANY($1::regprocedure[]) ORDER BY oid::regprocedure::text`,[signatures])).rows;
const objects = async () => (await db.query(`SELECT to_regclass('app_private.messaging_scan_batches')::text batches,
 to_regclass('app_private.messaging_scan_conversations')::text conversations,
 to_regclass('app_private.messaging_scan_receipts')::text receipts,
 to_regprocedure('public.messaging_scan_checkpoint(uuid,uuid,text,jsonb)')::text checkpoint`)).rows[0];
try {
 await db.connect();
 const installed=(await db.query('SELECT version FROM app_private.schema_migrations ORDER BY version')).rows.map(r=>r.version);
 assert(['20261111_004','20261120_001','20261204_001'].every(v=>installed.includes(v)),'Prerequisite missing');
 if(installed.includes(version)) {
  assert(Object.values(await objects()).every(Boolean),'Installed migration is incomplete');
  report.passed=true;
 } else {
  assert(Object.values(await objects()).every(v=>v===null),'Unrecorded checkpoint objects require review');
  const before=await schema();assert.equal(before.length,2);
  const prefix=`.vercel/backups/resumable-messaging-${Date.now()}`;
  await fs.mkdir('.vercel/backups',{recursive:true});
  await fs.writeFile(prefix+'.json',JSON.stringify({project,installed,functions:before,
   migration_sha256:createHash('sha256').update(source).digest('hex')},null,2));
  await fs.writeFile(prefix+'-rollback.txt',
   'Operational rollback: restore the preceding application revision and unset MESSAGING_RESUMABLE_SCAN_ENABLED.\n'+
   'Keep all additive checkpoint tables, receipts and migration ledger entries. Do not delete customer data or leases.\n');
  const install=async()=>{
   await db.query('BEGIN');await db.query("SET LOCAL lock_timeout='3s'; SET LOCAL statement_timeout='10s'");
   await db.query(sql);
   assert(Object.values(await objects()).every(Boolean));
   assert.deepEqual(await schema(),before,'Existing inquiry and claim functions changed');
   const privileges=(await db.query(`SELECT
    has_function_privilege('anon','public.messaging_scan_checkpoint(uuid,uuid,text,jsonb)','EXECUTE') anon,
    has_function_privilege('authenticated','public.messaging_scan_checkpoint(uuid,uuid,text,jsonb)','EXECUTE') authenticated,
    has_function_privilege('service_role','public.messaging_scan_checkpoint(uuid,uuid,text,jsonb)','EXECUTE') service`)).rows[0];
   assert.deepEqual(privileges,{anon:false,authenticated:false,service:true});
  };
  await install();await db.query('ROLLBACK');
  assert(Object.values(await objects()).every(v=>v===null));assert.deepEqual(await schema(),before);
  report.rollback_verified=true;
  if(apply) { await install();await db.query('COMMIT');report.applied=true; }
  report.passed=true;
  await fs.writeFile(prefix+'-receipt.json',JSON.stringify(report,null,2));
 }
} catch {
 await db.query('ROLLBACK').catch(()=>{});process.exitCode=1;
 // Error bodies/connection strings never go to logs.
} finally { await db.end().catch(()=>{});console.log(JSON.stringify(report)); }
