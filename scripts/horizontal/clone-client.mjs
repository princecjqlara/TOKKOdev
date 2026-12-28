import pg from 'pg';
import path from 'node:path';
import fs from 'node:fs';
export const ensure=condition=>{if(!condition)throw Error('invariant')};
export const sql=name=>fs.readFileSync(new URL('../../database/horizontal/'+name+'.sql',import.meta.url),'utf8');
export const clients=[];
export async function clone(node){
    const [, ,id,tag]=process.argv;
    ensure(/^pair-\d+$/.test(id)&&/^pair_\d+$/.test(tag)&&['primary','db2'].includes(node));
    const dir=path.resolve('.vercel/private-backups',id,'rehearsal');
    ensure(JSON.parse(fs.readFileSync(path.join(dir,'verified-'+tag+'.json'))).tag===tag);
    const password=fs.readFileSync(path.join(dir,'local.pw'),'utf8').trim();
    const db=new pg.Client({host:'127.0.0.1',port:55839,database:tag+'_'+node,user:'postgres',ssl:false,password});
    db.on('error',()=>{});
    await db.connect();
    clients.push(db);
    const {rows:[scope]}=await db.query(`SELECT current_setting('data_directory') data,inet_server_port() port,
        current_setting('listen_addresses') host,NOT EXISTS(SELECT FROM cron.job) idle,
        NOT EXISTS(SELECT FROM pg_foreign_server WHERE NOT srvoptions @> ARRAY['host=127.0.0.1','port=55839','dbname='||$1]) fenced`,[tag+'_db2']);
    ensure(path.resolve(scope.data)===path.join(dir,'cluster')&&scope.port===55839&&scope.host==='127.0.0.1'&&scope.fenced&&scope.idle);
    await db.query("SET TIME ZONE 'UTC';SET statement_timeout='8min';SET lock_timeout='5s';SET work_mem='12MB'");
    return db;
}
export async function close(){
    for(const db of clients){
        await db.query('ROLLBACK').catch(()=>{});
        await db.end().catch(()=>{});
    }
}
