// Fetch ALL conversations + full message history for SAMA KANA MEDIA from Facebook
// Graph API and save raw JSON locally for offline analysis.
//
// Usage: node scripts/fetch-sama-kana-conversations.mjs
//
// Reads SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY from .env.local, loads the page
// access token from the pages table, then walks /conversations with cursor
// pagination. Each batch of conversations (with up to 100 messages inline, then
// per-conversation deep pagination) is appended to data/sama-kana-media/.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'data', 'sama-kana-media');
const PAGE_NAME = 'SAMA KANA MEDIA';
const FB_GRAPH = 'https://graph.facebook.com';

function loadEnv() {
    const env = {};
    const text = fs.readFileSync(path.join(ROOT, '.env.local'), 'utf8');
    for (const line of text.split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
        if (m) env[m[1]] = m[2].replace(/^"|"$/g, '');
    }
    return env;
}

async function graphGet(url, tries = 3) {
    for (let attempt = 1; attempt <= tries; attempt++) {
        try {
            const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
            const body = await res.json().catch(() => ({}));
            if (!res.ok) {
                const err = body.error || {};
                // Code 4/17/32 = rate limit; back off and retry
                if ([4, 17, 32, 613].includes(err.code) && attempt < tries) {
                    const wait = attempt * 15_000;
                    console.log(`  rate limited (code ${err.code}), waiting ${wait / 1000}s...`);
                    await new Promise(r => setTimeout(r, wait));
                    continue;
                }
                throw new Error(`Graph ${res.status}: ${err.message || res.statusText} (code ${err.code})`);
            }
            return body;
        } catch (e) {
            if (attempt === tries) throw e;
            if (e.name === 'TimeoutError' || e.name === 'AbortError') {
                console.log(`  timeout, retry ${attempt}/${tries}...`);
                await new Promise(r => setTimeout(r, 5_000));
                continue;
            }
            throw e;
        }
    }
}

async function main() {
    const env = loadEnv();
    const { createClient } = await import('@supabase/supabase-js');
    const sb = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);

    const { data: page, error } = await sb.from('pages')
        .select('id, fb_page_id, name, access_token')
        .eq('fb_page_id', '717828411409985')
        .maybeSingle();
    if (error || !page) throw new Error('Could not load page: ' + (error?.message || 'not found'));
    console.log(`Page: ${page.name} (fb id ${page.fb_page_id})`);

    fs.mkdirSync(OUT_DIR, { recursive: true });

    // Resume support: remember cursor + which conversations are done
    const stateFile = path.join(OUT_DIR, '_fetch-state.json');
    const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { after: null, done: 0 };
    const conversationsFile = path.join(OUT_DIR, 'conversations.jsonl');
    const messagesFile = path.join(OUT_DIR, 'messages.jsonl');
    const logStream1 = fs.createWriteStream(conversationsFile, { flags: 'a' });
    const logStream2 = fs.createWriteStream(messagesFile, { flags: 'a' });

    let after = state.after;
    let done = state.done || 0;
    const t0 = Date.now();

    for (;;) {
        let url = `${FB_GRAPH}/${page.fb_page_id}/conversations?fields=id,participants,updated_time,messages.limit(100){id,message,from,created_time}&limit=50&access_token=${page.access_token}`;
        if (after) url += `&after=${encodeURIComponent(after)}`;

        const batch = await graphGet(url);
        const convs = batch.data || [];
        if (convs.length === 0 && !batch.paging?.next) break;

        for (const conv of convs) {
            // Messages may come inline (up to 100). If paging.next exists, deep-fetch the rest.
            let messages = conv.messages?.data ? [...conv.messages.data] : [];
            let msgNext = conv.messages?.paging?.next || null;
            const seen = new Set();
            while (msgNext && messages.length < 2000) {
                if (seen.has(msgNext)) break;
                seen.add(msgNext);
                try {
                    const page2 = await graphGet(msgNext);
                    const rows = page2.data || [];
                    messages.push(...rows);
                    msgNext = page2.paging?.next || null;
                } catch (e) {
                    console.log(`  ! messages deep fetch failed for ${conv.id}: ${e.message}`);
                    break;
                }
            }
            delete conv.messages;

            const participant = conv.participants?.data?.find(p => p.id !== page.fb_page_id);
            logStream1.write(JSON.stringify({
                conversation_id: conv.id,
                updated_time: conv.updated_time,
                psid: participant?.id || null,
                participant_name: participant?.name || null,
                message_count: messages.length
            }) + '\n');
            for (const m of messages) {
                logStream2.write(JSON.stringify({
                    conversation_id: conv.id,
                    message_id: m.id,
                    from: m.from?.id || null,
                    from_name: m.from?.name || null,
                    created_time: m.created_time,
                    text: m.message ?? null
                }) + '\n');
            }
            done++;
            if (done % 100 === 0) {
                const elapsed = ((Date.now() - t0) / 1000).toFixed(0);
                console.log(`  ${done} conversations saved... (${elapsed}s)`);
                fs.writeFileSync(stateFile, JSON.stringify({ after, done }));
            }
        }

        after = batch.paging?.cursors?.after || null;
        fs.writeFileSync(stateFile, JSON.stringify({ after, done }));
        if (!batch.paging?.next) break;
    }

    logStream1.end();
    logStream2.end();
    fs.writeFileSync(stateFile, JSON.stringify({ after, done, finishedAt: new Date().toISOString() }));
    console.log(`DONE. ${done} conversations fetched to ${OUT_DIR}`);
}

main().catch(e => {
    console.error('FATAL:', e.message);
    process.exit(1);
});
