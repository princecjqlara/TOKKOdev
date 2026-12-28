import { isDeepStrictEqual } from 'node:util';
import { searchDirectory } from '../../src/lib/shards/search.mjs';

// Compare an unfiltered list and a simple name query against the primary.
// Keep all Page IDs, contact IDs and tokens in memory. Never print rows.
export async function verifyDirectory(db, stores) {
    const summary = { readOnly:true, pages:0, indexedContacts:0, ready:0, incomplete:0,
        changed:0, matchedQueries:0, failedQueries:0, bulkSample:0, eligibleForSelection:0 };
    const pages = (await db.query('SELECT page_id FROM app_private.shard_split_pages ORDER BY page_id')).rows;
    const read = async page => (await db.query('SELECT public.tokko_shard_directory($1) AS slots',[page])).rows[0].slots;
    for (const {page_id:page} of pages) {
        summary.pages++;
        const slots = await read(page);
        if (!slots) { summary.incomplete++; continue; }
        let matched=0;
        let sample=0, eligible=0;
        for (const term of ['', 'a']) {
            const expected=await db.query(`SELECT id,count(*) over()::int AS total FROM public.contacts
                WHERE page_id=$1 AND ($2='' OR name ILIKE '%'||$2||'%')
                ORDER BY last_interaction_at DESC NULLS LAST,id LIMIT 25`,[page,term]);
            const actual=await searchDirectory(slots,stores,page,term,0,25);
            if (!actual || actual.count!==(expected.rows[0]?.total??0) ||
                !isDeepStrictEqual(actual.ids,expected.rows.map(row=>row.id))) continue;
            if (!term) {
                // Reapply the specific-contact Page and PSID filters used by
                // tracked bulk selection. No queue, sender or campaign writes.
                const { rows:[check] } = await db.query(`SELECT count(*)::int AS found,
                    count(*) FILTER(WHERE psid IS NOT NULL AND psid<>'')::int AS eligible
                    FROM public.contacts WHERE page_id=$1 AND id=ANY($2::uuid[])`,[page,actual.ids]);
                if (check.found!==actual.ids.length) continue;
                sample=check.found;
                eligible=check.eligible;
            }
            matched++;
        }
        if (!isDeepStrictEqual(slots,await read(page))) { summary.changed++; continue; }
        summary.matchedQueries+=matched;
        summary.failedQueries+=2-matched;
        if (matched===2) {
            summary.ready++;
            summary.bulkSample+=sample;
            summary.eligibleForSelection+=eligible;
            summary.indexedContacts+=slots.reduce((n,s)=>n+s.total,0);
        }
    }
    return summary;
}
