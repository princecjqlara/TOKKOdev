// Apply tag corrections for a Page based on analysis.json verdicts.
//
// Usage:
//   node scripts/apply-page-tag-corrections.mjs <fb_page_id> --dry-run   (default)
//   node scripts/apply-page-tag-corrections.mjs <fb_page_id> --apply
//
// Rules:
//   buyer/likely_buyer  -> add Converted (+ payment-ack tags for SAMA KANA where appropriate), remove Not Qualified
//   others              -> remove Converted and Qualified if present (wrong / auto-tag noise)
//
// Every action is recorded in data/page-<id>/tag-corrections.json for audit.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const FB_PAGE_ID = process.argv[2];
const APPLY = process.argv.includes('--apply');
if (!FB_PAGE_ID) { console.error('Usage: node scripts/apply-page-tag-corrections.mjs <fb_page_id> [--apply]'); process.exit(1); }
const DIR = path.join(ROOT, 'data', `page-${FB_PAGE_ID}`);

function loadEnv() {
    const env = {};
    for (const line of fs.readFileSync(path.join(ROOT, '.env.local'), 'utf8').split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
        if (m) env[m[1]] = m[2].replace(/^"|"$/g, '');
    }
    return env;
}

async function main() {
    const analysis = JSON.parse(fs.readFileSync(path.join(DIR, 'analysis.json'), 'utf8'));
    const env = loadEnv();
    const { createClient } = await import('@supabase/supabase-js');
    const sb = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);

    // Resolve page + tags
    const { data: page } = await sb.from('pages').select('id, name, fb_page_id').eq('fb_page_id', FB_PAGE_ID).maybeSingle();
    if (!page) throw new Error('page not found');
    const { data: tags } = await sb.from('tags').select('id, name, is_default').eq('page_id', page.id);
    const tagByName = Object.fromEntries((tags || []).map(t => [t.name, t.id]));
    const convertedId = tagByName['Converted'];
    const qualifiedId = tagByName['Qualified'];
    const notQualifiedId = tagByName['Not Qualified'];
    const paymentAckId = tagByName['Payment acknowledged in Messenger'];
    const conversionConfirmedId = tagByName['Conversion confirmed in Messenger'];
    const fullPaymentAckId = tagByName['Full payment acknowledged in Messenger'];
    console.log(`Page: ${page.name} | Converted tag: ${convertedId ? 'found' : 'MISSING'}`);

    // Load existing contact_tags rows for this page's contacts (per relevant tag)
    const relevantTagIds = [convertedId, qualifiedId, notQualifiedId, paymentAckId, conversionConfirmedId, fullPaymentAckId].filter(Boolean);
    const existing = new Map(); // contact_id -> Set(tag_id)
    for (const tid of relevantTagIds) {
        let from = 0;
        for (;;) {
            const { data } = await sb.from('contact_tags').select('id, contact_id').eq('tag_id', tid).order('id').range(from, from + 999);
            if (!data || !data.length) break;
            for (const r of data) {
                if (!existing.has(r.contact_id)) existing.set(r.contact_id, new Set());
                existing.get(r.contact_id).add(tid);
            }
            if (data.length < 1000) break;
            from += 1000;
        }
    }

    // Map psid -> contact id (analysis uses psids)
    const psids = analysis.results.map(r => r.psid).filter(Boolean);
    const psidToContact = new Map();
    for (let i = 0; i < psids.length; i += 200) {
        const batch = psids.slice(i, i + 200);
        const { data } = await sb.from('contacts').select('id, psid').eq('page_id', page.id).in('psid', batch);
        for (const c of data || []) psidToContact.set(c.psid, c.id);
    }
    console.log(`analysis contacts: ${analysis.results.length}, matched in DB: ${psidToContact.size}`);

    const actions = [];
    for (const r of analysis.results) {
        const contactId = r.psid ? psidToContact.get(r.psid) : null;
        if (!contactId) continue;
        const cur = existing.get(contactId) || new Set();
        const isBuyer = r.verdict === 'buyer' || r.verdict === 'likely_buyer';

        if (isBuyer) {
            const toAdd = [];
            if (convertedId && !cur.has(convertedId)) toAdd.push(convertedId);
            if (r.score >= 15 && paymentAckId && !cur.has(paymentAckId)) toAdd.push(paymentAckId);
            if (r.score >= 15 && conversionConfirmedId && !cur.has(conversionConfirmedId)) toAdd.push(conversionConfirmedId);
            if (notQualifiedId && cur.has(notQualifiedId)) {
                actions.push({ contact_id: contactId, psid: r.psid, name: r.name, verdict: r.verdict, score: r.score, op: 'remove', tag: 'Not Qualified', tag_id: notQualifiedId });
            }
            for (const tid of toAdd) {
                const tname = Object.entries(tagByName).find(([, id]) => id === tid)?.[0];
                actions.push({ contact_id: contactId, psid: r.psid, name: r.name, verdict: r.verdict, score: r.score, op: 'add', tag: tname, tag_id: tid });
            }
        } else {
            // not a buyer (or no data): remove wrongly-held Converted / Qualified
            if (convertedId && cur.has(convertedId)) {
                actions.push({ contact_id: contactId, psid: r.psid, name: r.name, verdict: r.verdict, score: r.score, op: 'remove', tag: 'Converted', tag_id: convertedId });
            }
            if (qualifiedId && cur.has(qualifiedId)) {
                actions.push({ contact_id: contactId, psid: r.psid, name: r.name, verdict: r.verdict, score: r.score, op: 'remove', tag: 'Qualified', tag_id: qualifiedId });
            }
        }
    }

    const addCount = actions.filter(a => a.op === 'add').length;
    const removeCount = actions.filter(a => a.op === 'remove').length;
    console.log(`planned actions: +${addCount} adds, -${removeCount} removes`);
    const byTag = {};
    for (const a of actions) byTag[`${a.op}:${a.tag}`] = (byTag[`${a.op}:${a.tag}`] || 0) + 1;
    console.log(JSON.stringify(byTag, null, 1));

    fs.writeFileSync(path.join(DIR, 'tag-corrections.json'), JSON.stringify({
        page_id: FB_PAGE_ID,
        mode: APPLY ? 'APPLY' : 'DRY_RUN',
        generated_at: new Date().toISOString(),
        summary: byTag,
        actions
    }, null, 1));

    if (!APPLY) {
        console.log('DRY RUN only. Re-run with --apply to write changes.');
        return;
    }

    // Apply in batches
    const adds = actions.filter(a => a.op === 'add');
    const removes = actions.filter(a => a.op === 'remove');
    for (let i = 0; i < adds.length; i += 500) {
        const rows = adds.slice(i, i + 500).map(a => ({ contact_id: a.contact_id, tag_id: a.tag_id }));
        const { error } = await sb.from('contact_tags').upsert(rows, { onConflict: 'contact_id,tag_id', ignoreDuplicates: true });
        if (error) throw new Error('add failed: ' + error.message);
        console.log(`  added ${Math.min(i + 500, adds.length)}/${adds.length}`);
    }
    // Batch deletes: per tag, delete rows whose contact_id is in the removal list
    const byTagDeletes = new Map();
    for (const a of removes) {
        if (!byTagDeletes.has(a.tag_id)) byTagDeletes.set(a.tag_id, []);
        byTagDeletes.get(a.tag_id).push(a.contact_id);
    }
    let removed = 0;
    for (const [tagId, contactIds] of byTagDeletes) {
        for (let i = 0; i < contactIds.length; i += 500) {
            const batch = contactIds.slice(i, i + 500);
            const { error, count } = await sb.from('contact_tags')
                .delete()
                .eq('tag_id', tagId)
                .in('contact_id', batch);
            if (error) throw new Error('remove failed: ' + error.message);
            removed += count || batch.length;
            console.log(`  removed ${removed}/${removes.length}`);
        }
    }
    console.log('DONE applying tag corrections.');
}

main().catch(e => { console.error('FATAL', e); process.exit(1); });
