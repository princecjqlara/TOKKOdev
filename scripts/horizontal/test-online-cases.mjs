import assert from 'node:assert/strict';
export async function runCases({main,peer,connectMain,connectPeer,page,campaign,sync,enqueue,contacts,verify}){
    const row=async(q,args=[]) => (await main.query(q,args)).rows[0];
    const state=()=>row('SELECT * FROM horizontal.online_control');
    const tick=()=>main.query('CALL horizontal.online_tick()');
    await tick();
    assert.equal((await state()).enabled,false);
    const alerts=async()=>Number((await row('SELECT count(*) n FROM net.requests')).n);
    assert.equal(await alerts(),1);
    await main.query('SELECT public.tokko_review_capacity(incident) FROM horizontal.capacity');
    await tick();
    assert.equal(await alerts(),1);
    assert.equal((await row("SELECT command FROM cron.job WHERE active AND schedule='22 */4 * * *'")).command,
        'CALL horizontal.online_tick()');
    await main.query('SET ROLE service_role');
    await assert.rejects(tick(),{code:'42501'});
    await assert.rejects(main.query('SELECT horizontal.online_publish()'),{code:'42501'});
    await main.query('RESET ROLE');
    await verify();
    console.log('PASS schedule and idle verification');
    await main.query("UPDATE horizontal.online_control SET enabled=true");
    const sizes=async(a,b)=>{
        await main.query('UPDATE horizontal.fake_size SET n=$1',[a]);
        await peer.query('UPDATE horizontal.fake_size SET n=$1',[b]);
    };
    await sizes(350000000,300000000);
    await tick();
    assert.equal((await state()).outcome,'within_limits');
    assert.deepEqual((await row("SELECT public.tokko_capacity_status()->'balance' b")).b,
        {primary:2048,db2:2048,scheduled:true,enabled:true,pending:false,outcome:'within_limits'});
    assert.equal(await alerts(),1);
    await sizes(410000000,350000000);
    await tick();
    assert.equal((await state()).outcome,'expand');
    await main.query('SELECT public.tokko_review_capacity(incident) FROM horizontal.capacity');
    assert.equal((await row("SELECT recommendation FROM horizontal.capacity")).recommendation,'expand');
    await tick();
    assert.equal(await alerts(),2);
    await sizes(350000000,299999999);
    const draft=()=>main.query("UPDATE public.campaigns SET status='draft',loop_status='stopped'");
    for(const set of ["status='sending'","status='scheduled'","loop_status='active'"]){
        await main.query('UPDATE public.campaigns SET '+set);
        await tick();
        assert.equal((await state()).outcome,'busy',set);
        await draft();
    }
    const other=await connectMain();
    const prepare=async()=>{
        await main.query('SELECT horizontal.check_capacity()');
        assert.equal((await row('SELECT horizontal.online_prepare() ok')).ok,true);
        return state();
    };
    const publish=()=>row('SELECT horizontal.online_publish() ok');
    const reconcile=async()=> (await row('SELECT horizontal.online_reconcile() result')).result;
    await main.query("INSERT INTO public.page_contact_imports(page_id,lease_until) VALUES($1,now()+interval '1 hour')",[page]);
    await tick();
    assert.equal((await state()).outcome,'busy');
    await main.query('DELETE FROM public.page_contact_imports');
    // A missing placement must fail even if the remainder of the peer is responsive.
    const epoch=await peer.query('UPDATE horizontal.buckets SET epoch=epoch+1 WHERE bucket=1 RETURNING epoch');
    assert.equal(epoch.rowCount,1);
    await assert.rejects(main.query('SELECT count(*) FROM public.contacts'),{code:'40001'});
    await peer.query('UPDATE horizontal.buckets SET epoch=epoch-1 WHERE bucket=1');
    await verify();
    await prepare();
    assert.equal((await row('SELECT horizontal.online_prepare() ok')).ok,false);
    await sizes(350000000,499000000);
    await assert.rejects(publish(),{code:'55P03'});
    await sizes(350000000,299999999);
    await reconcile();
    // Crash the coordinator backend after full readback but before COMMIT.
    // Only the disposable loopback cluster is connected by the parent fixture.
    await prepare();
    const victim=await connectMain();
    victim.on('error',()=>{});
    await victim.query('BEGIN');
    assert.equal((await victim.query('SELECT horizontal.online_publish() ok')).rows[0].ok,true);
    const killed=await row("SELECT pg_terminate_backend($1,3000) ok WHERE current_database() LIKE 'synthetic_%'",[victim.processID]);
    assert.equal(killed.ok,true);
    assert.equal(await reconcile(),'interrupted');
    await verify();
    // A remote connection loss, including a stale foreign snapshot, must
    // abort the statement. No local destination retry is permitted.
    await prepare();
    await main.query("ALTER SERVER tokko_horizontal_store OPTIONS(SET port '1')");
    try {
        await assert.rejects(publish(),{code:'08001'});
        await assert.rejects(main.query('SELECT count(*) FROM public.contacts'),{code:'08001'});
    } finally {await main.query("ALTER SERVER tokko_horizontal_store OPTIONS(SET port '55838')");}
    assert.equal(await reconcile(),'interrupted');
    await verify();
    console.log('PASS active import, invalid epoch, duplicate planning, full destination, coordinator crash and DB2 disconnect');
    const locked=await prepare();
    await other.query('BEGIN');
    await other.query('SELECT FROM horizontal.contact_tags WHERE contact_id IN (SELECT id FROM horizontal.contacts WHERE bucket=$1) FOR UPDATE',[locked.slot]);
    await assert.rejects(publish(),{code:'55P03'});
    await other.query('ROLLBACK');
    assert.equal(await reconcile(),'interrupted');
    const held=await prepare();
    await main.query(`INSERT INTO horizontal.dispatch_holds(member_key,receipt)
        SELECT sha256(uuid_send($1)||uuid_send(id)),sha256(uuid_send(id)) FROM horizontal.contacts WHERE bucket=$2`,
        [campaign,held.slot]);
    await assert.rejects(publish(),{code:'55P03'});
    await main.query('DELETE FROM horizontal.dispatch_holds');
    await reconcile();
    await main.query("CREATE TEMP TABLE saved_lease AS SELECT campaign_delivery_lease_until lease FROM public.pages");
    await main.query("UPDATE public.pages SET campaign_delivery_lease_until=now()+interval '1 hour'");
    await tick();
    assert.equal((await state()).outcome,'busy');
    await main.query("UPDATE public.pages SET campaign_delivery_lease_until=(SELECT lease FROM saved_lease)");
    await verify();
    console.log('PASS boundaries, deduplication, campaign, lease, hold and locked child skips');

    // Fault injection. A trigger changing a single queue timestamp must
    // abort before a single source row is retired.
    await peer.query(`CREATE FUNCTION horizontal.change_time() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN NEW.scheduled_at:=now(); RETURN NEW; END $$;
        CREATE TRIGGER change_time BEFORE INSERT ON horizontal.campaign_recipients FOR EACH ROW
            EXECUTE FUNCTION horizontal.change_time()`);
    await assert.rejects(tick(),/readback mismatch/);
    await peer.query('DROP TRIGGER change_time ON horizontal.campaign_recipients');
    await verify();
    await tick();
    assert.equal((await state()).outcome,'interrupted');

    await peer.query(`CREATE FUNCTION horizontal.skip_copy() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RETURN NULL; END $$;
        CREATE TRIGGER skip_copy BEFORE INSERT ON horizontal.contact_tags FOR EACH ROW
        EXECUTE FUNCTION horizontal.skip_copy()`);
    await assert.rejects(tick(),/Incomplete copy/);
    await peer.query('DROP TRIGGER skip_copy ON horizontal.contact_tags');
    await tick();
    await verify();
    // Commit only the remote half, exactly as a coordinator crash after
    // postgres_fdw's pre-commit would leave it.
    const split=await prepare();
    await main.query(`INSERT INTO horizontal_peer.online_command(ticket,slot,generation,operation,body)
        SELECT ticket,slot,generation+1,'copy',horizontal.online_snapshot(slot,generation)
        FROM horizontal.online_control`);
    assert.equal((await peer.query('SELECT FROM horizontal.contacts WHERE bucket=$1',[split.slot])).rowCount,split.planned_count);
    await sync();
    assert.equal(await enqueue(),0);
    await main.query('BEGIN');
    await main.query(`UPDATE public.pages SET campaign_delivery_cooldown_until=NULL,
        campaign_delivery_lease_until=now()+interval '5 minutes';
        UPDATE public.campaigns SET status='sending'`);
    const claim=await row(`SELECT count(*)::int n,count(DISTINCT contact_id)::int ids FROM
        horizontal.claim_recipients($1,(SELECT campaign_delivery_owner FROM public.pages),100,NULL,false)`,[campaign]);
    assert.deepEqual(claim,{n:100,ids:100});
    await main.query('ROLLBACK');
    await tick();
    assert.equal((await state()).outcome,'interrupted');
    assert.equal((await peer.query('SELECT FROM horizontal.contacts WHERE bucket=$1',[split.slot])).rowCount,0);
    await verify();
    console.log('PASS changed readback rollback, remote-only commit, resync, duplicate claim exclusion and recovery');

    // Commit stays private while unrelated writes and complete reads run.
    const moving=await prepare();
    await main.query('BEGIN');
    assert.equal((await publish()).ok,true);
    assert.equal((await other.query('SELECT FROM public.contacts')).rowCount,100);
    const unaffected=contacts.find(c=>c.bucket!==moving.slot&&c.node==='primary');
    await other.query('BEGIN');
    await other.query("SET LOCAL lock_timeout='300ms'");
    await other.query("UPDATE public.contacts SET name='unrelated' WHERE id=$1",[unaffected.contact_id]);
    await assert.rejects(other.query('SELECT FROM horizontal.owners WHERE bucket=$1 FOR SHARE NOWAIT',[moving.slot]),{code:'55P03'});
    await other.query('ROLLBACK');
    await main.query('ROLLBACK');
    assert.equal(await reconcile(),'interrupted');
    await verify();
    await main.query('SELECT public.tokko_review_capacity(incident) FROM horizontal.capacity');
    const priorAlerts=await alerts();
    await tick();
    assert.equal((await state()).outcome,'moved');
    assert.equal(await alerts(),priorAlerts);
    await verify();
    await sync();
    assert.equal(await enqueue(),0);
    console.log('PASS primary to DB2');
    // Increase DB2 live byte and contact totals so the opposite direction
    // is useful. Put small unrelated contacts in otherwise empty slots.
    await peer.query(`INSERT INTO horizontal.contacts(page_id,psid,bucket)
        SELECT $1,'padding-'||b,bucket FROM (
            SELECT DISTINCT ON (bucket) b,bucket FROM generate_series(1,1000)b
            JOIN horizontal.buckets ON bucket=horizontal.bucket_for($1,'padding-'||b)
            WHERE bucket NOT IN (SELECT bucket FROM horizontal.contacts) LIMIT 80
        ) load`,[page]);
    await sizes(299999999,350000000);
    const reverse=await prepare();
    assert.equal(reverse.source,'db2');
    const remote=await connectPeer();
    await remote.query('BEGIN');
    await remote.query('SELECT FROM horizontal.contacts WHERE bucket=$1 FOR UPDATE',[reverse.slot]);
    await assert.rejects(publish(),{code:'55P03'});
    await remote.query('ROLLBACK');
    await main.query('BEGIN');
    await main.query('SELECT * FROM horizontal_peer.storage_meter');
    await assert.rejects(publish(),/Fresh owner snapshots/);
    await main.query('ROLLBACK');
    await other.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await other.query('SELECT FROM horizontal.owners');
    assert.equal((await publish()).ok,true);
    assert.equal(await reconcile(),'readers');
    assert.equal((await other.query('SELECT FROM public.campaign_recipients')).rowCount,100);
    await other.query('COMMIT');
    await peer.query("DELETE FROM horizontal.contacts WHERE psid LIKE 'padding-%'");
    await verify();
    await sync();
    await main.query('UPDATE horizontal.online_control SET enabled=false');
    await tick();
    assert.equal((await state()).outcome,'moved');
    assert.equal((await peer.query('SELECT FROM horizontal.buckets WHERE bucket=$1',[reverse.slot])).rowCount,0);
    assert.equal(await reconcile(),'idle');
    await verify();
    assert.equal(await enqueue(),0);
    console.log('PASS DB2 to primary, stale snapshot, remote lock, delayed cleanup and recovery when disabled');
}
