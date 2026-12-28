// Restore-pair local fixture only. Never attach the production worker or jobs.
import {clone,close,ensure,sql} from './clone-client.mjs';
import {relations} from './move.mjs';
import {twoStoreTargets} from './placement.mjs';
import {compatibility} from './rehearse-compat.mjs';
import {randomBytes} from 'node:crypto';

let phase='local scope';
const source=t=>(t==='contact_interaction_hourly_stats'?'app_private':'public')+'.'+t;
const one=async(db,q,a=[])=> (await db.query(q,a)).rows[0];
const size=async db=>Number((await one(db,"SELECT pg_database_size(current_database()) bytes")).bytes);
const signature=async(db,table)=>one(db,`SELECT count(*)::int n,
    encode(sha256(convert_to(coalesce(string_agg(d,'' ORDER BY d COLLATE "C"),''),'UTF8')),'hex') hash FROM
    (SELECT encode(sha256(convert_to(to_jsonb(x)::text,'UTF8')),'hex') d FROM ${table} x) s`);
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
    ensure((await one(b,"SELECT NOT EXISTS(SELECT FROM horizontal.buckets) ok")).ok);
    const initial=await size(p);
    await p.query("BEGIN; SET LOCAL tokko.horizontal_quiesced='verified'");
    await b.query('BEGIN');
    await p.query('LOCK TABLE '+relations.map(source).join(',')+',public.pages,public.campaigns,public.tags,public.workflow_automations,public.users,public.page_contact_imports,tokko_operator.profile_control IN ACCESS EXCLUSIVE MODE NOWAIT');
    await b.query("LOCK TABLE tokko_store.contact_profiles,tokko_store.profile_updates,horizontal.buckets IN SHARE ROW EXCLUSIVE MODE NOWAIT");
    // Prevent a full scan of the failure log for every retired parent.
    await p.query(`CREATE INDEX IF NOT EXISTS failure_contact ON public.campaign_delivery_failures(contact_id);
        CREATE INDEX IF NOT EXISTS outbound_contact ON public.outbound_message_events(contact_id)`);
    phase='constrain baseline';
    ensure((await one(p,`SELECT (SELECT max(version) FROM horizontal.routing_migrations)='20261229_003'
        AND NOT EXISTS(SELECT FROM cron.job WHERE active AND jobname IN
            ('tokko-contact-ownership','tokko-db2-directory','tokko-campaign-delivery','tokko-saved-data-workers'))
        AND (SELECT count(*) FROM horizontal.owners WHERE state='ready' AND node='primary' AND epoch=1)=4096 ok`)).ok);
    ensure((await one(b,`SELECT (SELECT max(version) FROM horizontal.routing_migrations)='20261229_002'
        AND NOT EXISTS(SELECT FROM tokko_store.profile_updates)
        AND NOT EXISTS(SELECT FROM horizontal.buckets)
        AND NOT EXISTS(SELECT FROM horizontal.queue_leases) ok`)).ok);
    const expected=await one(p,`SELECT (SELECT count(*)::int FROM public.contacts WHERE profile_version IS NOT NULL) profiles,
        (SELECT count(*)::int FROM public.campaign_recipients r JOIN public.campaigns c ON c.id=r.campaign_id
           WHERE c.last_error LIKE 'Stopped manually.%') stopped`);
    for(const t of relations)expected[t]=(await one(p,'SELECT count(*)::int n FROM '+source(t))).n;
    ensure((await one(p,`SELECT NOT EXISTS(SELECT FROM public.contacts WHERE profile_pending)
        AND NOT EXISTS(SELECT FROM public.campaign_recipients WHERE status IS DISTINCT FROM 'pending'
            OR claim_token IS NOT NULL OR claimed_at IS NOT NULL)
        AND NOT EXISTS(SELECT FROM public.campaigns WHERE status IN ('sending','scheduled') OR loop_status='active')
        AND NOT EXISTS(SELECT FROM public.pages WHERE campaign_delivery_lease_until>now() OR messaging_auto_tag_lease_until>now())
        AND NOT EXISTS(SELECT FROM public.page_contact_imports WHERE lease_until>now())
        AND NOT EXISTS(SELECT FROM tokko_operator.profile_retired) ok`)).ok);
    const {rows:inventory}=await p.query(`WITH counts AS (SELECT contact_id,count(*) n FROM public.campaign_recipients GROUP BY 1),
        slots AS (SELECT horizontal.bucket_for(c.page_id,c.psid) bucket,count(*)::int n,coalesce(sum(x.n),0)::int queued
            FROM public.contacts c LEFT JOIN counts x ON c.id=x.contact_id GROUP BY 1)
        SELECT o.bucket,o.node,coalesce(s.n,0) n,coalesce(s.queued,0) queued
        FROM horizontal.owners o LEFT JOIN slots s USING(bucket) WHERE state='ready' AND node='primary' ORDER BY bucket`);
    const target=[...twoStoreTargets(inventory)];
    ensure(target.length===2048);
    await b.query("INSERT INTO horizontal.buckets(bucket,epoch,active) SELECT unnest($1::int[]),2,false",[target]);
    phase='resolve legacy profiles';
    // Stream the old profile store. Materializing a second copy of the remote
    // bodies on primary would consume the margin needed for the table rewrite.
    await p.query(`CREATE TEMP VIEW old_profiles AS SELECT version,contact_id,page_id,psid,body FROM tokko_operator.remote_profiles`);
    ensure((await one(p,`SELECT NOT EXISTS(SELECT FROM public.contacts c FULL JOIN old_profiles r
        ON c.id=r.contact_id AND c.page_id=r.page_id AND c.psid=r.psid AND r.version=c.profile_version
        WHERE c.profile_version IS DISTINCT FROM r.version) ok`)).ok);
    await p.query(`CREATE TEMP TABLE moving ON COMMIT DROP AS SELECT id,horizontal.bucket_for(page_id,psid) bucket
        FROM public.contacts WHERE horizontal.bucket_for(page_id,psid)=ANY($1::int[])`,[target]);
    await p.query("CREATE UNIQUE INDEX ON moving(id);ANALYZE moving");
    const transfer={};
    for(const t of relations){
        phase='copy '+t;
        const select=t==='contacts'?`SELECT c.id,c.page_id,c.psid,c.name,coalesce(c.profile_pic,r.body->>'profile_pic') profile_pic,
                c.last_interaction_at,c.created_at,c.updated_at,c.first_interaction_at,
                coalesce(c.best_contact_hours,nullif(r.body->'best_contact_hours','null'::jsonb)) best_contact_hours,
                coalesce(c.interaction_count,(r.body->>'interaction_count')::int) interaction_count,c.best_contact_hour,
                coalesce(c.best_contact_confidence,r.body->>'best_contact_confidence') best_contact_confidence,
                c.last_inbound_at,c.tokko_inquiry_origin_mid,m.bucket
            FROM public.contacts c JOIN moving m USING(id) LEFT JOIN old_profiles r ON r.version=c.profile_version`:
            `SELECT t.* FROM ${source(t)} t JOIN moving m ON m.id=t.contact_id`;
        await p.query('CREATE TEMP VIEW transfer_'+t+' AS '+select);
        await p.query('DECLARE items NO SCROLL CURSOR FOR SELECT to_jsonb(x)::text payload FROM transfer_'+t+' x');
        for(;;){
            const {rows}=await p.query('FETCH FORWARD 2500 FROM items');
            if(!rows.length)break;
            const inserted=await b.query(`INSERT INTO horizontal.${t} SELECT * FROM jsonb_populate_recordset(NULL::horizontal.${t},$1::jsonb)`,
                ['['+rows.map(x=>x.payload).join(',')+']']);
            ensure(inserted.rowCount===rows.length);
        }
        await p.query('CLOSE items');
        phase='exact readback '+t;
        const [old,stored]=await Promise.all([signature(p,'transfer_'+t),signature(b,'horizontal.'+t)]);
        ensure(old.n===stored.n&&old.hash===stored.hash);
        transfer[t]=old.n;
        console.log({verified:t,n:old.n});
        await p.query('DROP VIEW transfer_'+t);
    }
    ensure((await one(b,"SELECT NOT EXISTS(SELECT FROM horizontal.live_contacts) ok")).ok);
    const peerStaged=await size(b);
    ensure(peerStaged<450000000);
    console.log({initial,withTemp:await size(p),peerStaged});
    phase='detach old paths';
    await p.query(`DROP VIEW horizontal.recipient_routes,horizontal.contact_routes RESTRICT;
        UPDATE tokko_operator.profile_control SET mode='off',readers_verified=false;`);
    for(const t of relations)await p.query('ALTER TABLE '+source(t)+' DISABLE TRIGGER USER');
    for(const t of [...relations].reverse()){
        phase='retire moved '+t;
        const result=await p.query(`DELETE FROM ${source(t)} t USING moving m WHERE t.${t==='contacts'?'id':'contact_id'}=m.id`);
        ensure(result.rowCount===transfer[t]);
    }
    phase='retained contacts';
    await p.query(`DROP TABLE moving;
        ALTER TABLE public.contacts ADD COLUMN horizontal_slot smallint;
        ALTER TABLE public.contacts ALTER COLUMN horizontal_slot TYPE integer
            USING horizontal.bucket_for(page_id,psid);`);
    console.log({primaryAfterRewrite:await size(p)});
    await p.query(`
        UPDATE public.contacts c SET profile_version=NULL,profile_pic=x.profile_pic,best_contact_hours=x.best_contact_hours,
            best_contact_confidence=x.best_contact_confidence,interaction_count=x.interaction_count,
            horizontal_slot=horizontal.bucket_for(c.page_id,c.psid)
        FROM old_profiles r CROSS JOIN LATERAL jsonb_populate_record(NULL::public.contacts,r.body) x
        WHERE c.id=r.contact_id AND c.profile_version=r.version;
        DROP VIEW old_profiles;`);
    console.log({primaryAfterSlot:await size(p)});
    phase='adoption';
    await p.query("DELETE FROM horizontal.buckets WHERE bucket=ANY($1::int[])",[target]);
    await p.query(sql('adopt'));
    await p.query("UPDATE horizontal.owners SET node='db2',epoch=2 WHERE bucket=ANY($1::int[])",[target]);
    await b.query('UPDATE horizontal.buckets SET active=true');
    ensure(await size(p)<485000000);
    phase='DB2 stage commit';
    await b.query('COMMIT');
    phase='coordinator verification';
    await compatibility(p,b,expected);
    phase='primary commit';
    await p.query("NOTIFY pgrst,'reload schema'");
    await p.query('COMMIT');
    console.log({split:true,primaryBytes:await size(p),db2Bytes:await size(b)});
}catch(e){
    console.error({phase,code:e.code||e.name,position:e.position,step:e.stack?.match(/rehearse-split\.mjs:(\d+)/)?.[1]});
    process.exitCode=1;
}finally{await close()}
