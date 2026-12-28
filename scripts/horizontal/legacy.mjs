import { relations } from './move.mjs';

// Keep exactly the same 12 bits used by horizontal.bucket_for. Contact
// identity and the Page are both part of this key.
const bucket="('x'||substr(md5(page_id::text||':'||psid),1,3))::bit(12)::int";
export async function histogram(db) {
    const counts=Array(4096).fill(0);
    const {rows}=await db.query(`SELECT ${bucket} slot,count(*)::int n FROM public.contacts GROUP BY 1`);
    for(const row of rows) {
        if(row.slot===null) throw Error('Unroutable contact');
        counts[row.slot]=row.n;
    }
    return counts;
}

// Read one complete bucket from a repeatable-read snapshot. A missing
// profile is an error, never a reason to reconstruct it from a routing row.
// Use text payloads to preserve 64-bit IDs and timestamps exactly.
export async function legacySnapshot(db,slot) {
    const {rows}=await db.query(`SELECT id,profile_version FROM public.contacts WHERE ${bucket}=$1`,[slot]);
    if(!rows.length||rows.length>500) throw Error('Bucket size outside rehearsal bounds');
    const ids=rows.map(r=>r.id);
    const versions=rows.map(r=>r.profile_version).filter(Boolean);
    const {rows:[contacts]}=await db.query(`
        WITH remote AS MATERIALIZED (
            SELECT version,contact_id,page_id,psid,body FROM tokko_operator.remote_profiles
            WHERE version=ANY($2::uuid[])
        ), full_rows AS (
            SELECT (to_jsonb(c)-'profile_version'-'profile_pending') ||
                jsonb_build_object('bucket',$3::int,
                  'profile_pic',coalesce(to_jsonb(c.profile_pic),r.body->'profile_pic'),
                  'best_contact_hours',coalesce(c.best_contact_hours,r.body->'best_contact_hours'),
                  'best_contact_confidence',coalesce(to_jsonb(c.best_contact_confidence),r.body->'best_contact_confidence'),
                  'interaction_count',coalesce(to_jsonb(c.interaction_count),r.body->'interaction_count')) AS item
            FROM public.contacts c LEFT JOIN remote r
              ON r.version=c.profile_version AND r.contact_id=c.id AND r.page_id=c.page_id AND r.psid=c.psid
            WHERE c.id=ANY($1::uuid[]) AND (c.profile_version IS NULL OR r.version IS NOT NULL)
              AND jsonb_typeof(c.best_contact_hours) IS DISTINCT FROM 'string'
        ) SELECT count(*)::int n,jsonb_agg(item ORDER BY item::text COLLATE "C")::text payload FROM full_rows`,
        [ids,versions,slot]);
    if(contacts.n!==ids.length) throw Error('Incomplete source profiles');
    const data={contacts:contacts.payload},counts={contacts:contacts.n};
    for(const name of relations.slice(1)) {
        const schema=name==='contact_interaction_hourly_stats'?'app_private':'public';
        const {rows:[r]}=await db.query(`
            SELECT count(*)::int n,coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text COLLATE "C"),'[]')::text AS payload
            FROM ${schema}.${name} t WHERE contact_id=ANY($1::uuid[])`,[ids]);
        data[name]=r.payload;
        counts[name]=r.n;
    }
    return {data,counts,rehydrated:versions.length};
}
