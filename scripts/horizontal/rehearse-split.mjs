// Restore-pair local fixture only. Never attach the production worker or jobs.
import {clone,close,ensure,sql} from './clone-client.mjs';
import {split} from './split-pair.mjs';
import {randomBytes} from 'node:crypto';
// Mirror link permissions discarded by pg_restore --no-privileges. Never
// use the administrator mapping for the horizontal resync check.
async function privateLink(p,b){
    const password=randomBytes(32).toString('hex');
    await b.query("ALTER ROLE tokko_horizontal_link LOGIN NOINHERIT PASSWORD '"+password+"'");
    await b.query(sql('link').split('-- COORDINATOR ONLY')[0].split('GRANT CONNECT ON DATABASE postgres TO tokko_horizontal_link;')[1].split('DO $check$')[0]);
    await p.query("ALTER USER MAPPING FOR CURRENT_USER SERVER tokko_horizontal_store OPTIONS (SET user 'tokko_horizontal_link', SET password '"+password+"')");
    await p.query("GRANT USAGE ON SCHEMA public TO service_role");
    // The first rehearsal backup predates the five command grants. Record
    // that local equivalent only when starting with the intact read link.
    const primary=(await one(p,'SELECT max(version) v FROM horizontal.routing_migrations')).v;
    const peer=(await one(b,'SELECT max(version) v FROM horizontal.routing_migrations')).v;
    ensure((primary==='20261229_002'&&peer==='20261229_001')||
        (primary==='20261229_003'&&peer==='20261229_002'));
    for(const name of ['write_batch','recipient_batch','claim_batch','write_insight','mutate']){
        const row=await one(p,"SELECT coalesce(ftoptions @> ARRAY['updatable=true'],false) enabled FROM pg_foreign_table WHERE ftrelid=$1::regclass",['horizontal_peer.'+name]);
        if(!row.enabled)await p.query("ALTER FOREIGN TABLE horizontal_peer."+name+" OPTIONS (ADD updatable 'true')");
    }
    if(peer==='20261229_001'){
        await b.query("INSERT INTO horizontal.routing_migrations(version) VALUES('20261229_002')");
        await p.query("INSERT INTO horizontal.routing_migrations(version) VALUES('20261229_003')");
    }
}
try{
    const p=await clone('primary'),b=await clone('db2');
    await privateLink(p,b);
    await split(p,b);
}catch(e){console.error({code:e.code||e.name});process.exitCode=1;}finally{await close()}
