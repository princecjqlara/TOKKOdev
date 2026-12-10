// Analyze locally-fetched conversations for a Page and classify purchase signals.
//
// Usage: node scripts/analyze-page-conversations.mjs <fb_page_id>
//
// Reads  data/page-<id>/conversations.jsonl + messages.jsonl
// Writes data/page-<id>/analysis.json:
//   per-contact verdict {buyer | likely_buyer | prospect | unclear | not_buyer | page_only | no_data}
//   with evidence quotes, plus tag recommendations.

import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const FB_PAGE_ID = process.argv[2];
if (!FB_PAGE_ID) { console.error('Usage: node scripts/analyze-page-conversations.mjs <fb_page_id>'); process.exit(1); }
const DIR = path.join(ROOT, 'data', `page-${FB_PAGE_ID}`);

// ---------------------------------------------------------------------------
// Signal patterns. Business sells AI commercial videos/photo ads in the PH;
// payments via GCash with receipts. Patterns validated against real transcripts:
//  - "Done payment napo" / "Na send Kona po Ang bayad" / "Dp sent" = buyer
//  - "Magkano ang bayad?" = question, NOT payment
//  - "Wala akong pang bayad" = refusal, NOT payment
//  - Page bulk campaign blasts must never count as evidence
// ---------------------------------------------------------------------------

const P = {
    customerPaid: [
        /\bbayad\s+(na|napo|na\s+po|ko\s+na|na\s+ako)\b/i,
        /\bna\s*send\s*(ko\s*)?(na|napo|na\s+po)?\s*(ang\s*)?(bayad|payment|gcash|pera|dp)\b/i,
        /\b(nasend|na\s+send)\s+ko\s+(na\s+)?(po\s+)?(ang\s+)?(bayad|payment|gcash|pera|dp)/i,
        /\b(paid|payed)\s*(na|napo|na\s+po|already)?\b/i,
        /\bi\s+paid\b/i,
        /\bnagbayad\s*(na|napo|na\s+po|ako)?\b/i,
        /\bpayment\s+(sent|done)\b/i,
        /\bdone\s+payment\b/i,
        /\bsent\s+(the\s+)?(payment|money|half|down|dp)\b/i,
        /\bdp\s+(sent|done|paid|na|napo)\b/i,
        /\bsent\s+(na\s+)?(po\s+)?(na\s+)?(yung|ung|ang)\s+(bayad|dp|down|payment|receipt)/i,
        /\bgcash\b.{0,40}\b(ref|reference|receipt|sent|proof)\b/i,
        /\b(ref|reference)\s*(no|number)?\s*[:=]?\s*[0-9]{4,}/i,
        /\btransfer(ed)?\s+(the\s+)?(payment|money)\b/i,
        /\bbayaran\s+ko\s+na\b/i,
        /\bgumastos\s+na\b/i
    ],
    customerThanks: [
        /\bsalamat\s+(po|pd|madam|sir|dami|ng\s+marami|ng\s+marame|ng\s+sobra)\b/i,
        /\bthank\s*(you|s|u)\s*(po|so\s+much|madam|sir)?\b/i,
        /\bthankyou\b/i,
        /\bthnks\b/i,
        /\btenk\s*(yu|you)\b/i
    ],
    customerReceived: [
        /\b(nareceive|nakareceive|natanggap|nakuha\s+ko\s+na|kuha\s+ko\s+na)\b/i,
        /\bgumagana\b/i,
        /\bgana\s+(na|siya)\b/i,
        /\bworking\s+(na|napo|na\s+po)\b/i,
        /\bok\s+na\s+(po\s+)?(siya|yan|ito)\b/i,
        /\bdumating\s+na\b/i
    ],
    transferRequest: [
        /Messenger automatically created a transfer request/i
    ],
    pageOrderRequest: [
        /You requested\s*(PHP|₱)\s*[\d,.]+/i,
        /review and confirm this order/i
    ],
    pagePaymentConfirm: [
        /\bpayment\s+(received|confirmed|verified|noted)\b/i,
        /\b(received|nareceive)\s+(your|the)\s+payment\b/i,
        /\bnareceive\s+(na\s+)?(po\s+)?(namin|ko)\s+(ang\s+)?(payment|bayad)\b/i,
        /\bconfirmed\s+(na\s+)?(po\s+)?(ang\s+)?(payment|bayad)\b/i,
        /\bcheck(ed)?\s+ko\s+na\s+(po\s+)?(ang\s+)?(payment|bayad)\b/i,
        /\bthank\s+you\s+po?\s+sa\s+(payment|bayad)\b/i,
        /\bsa\s+(payment|bayad)\s+(po\s+)?(salamat|thanks)/i,
        /\bnakita\s+ko\s+(na\s+)?(po\s+)?(yung|ung|ang)\s+(bayad|payment|receipt)\b/i
    ],
    notBuyer: [
        /\bscam(mers?)?\b/i,
        /\b(kalokoha?|lokohan|manloloko)\b/i,
        /\bi\s+am\s+not\s+interested\b/i,
        /\bnot\s+interested\s*(po|na|nmn)?\b/i,
        /\bwala\s+(akong|kaming)\s+(pang?\s*)?bayad\b/i,
        /\bwalang\s+(pera|pambayad)\b/i,
        /\bwala\s+akong\s+(pera|money|budget)\b/i,
        /\b(wala\s+pa|d\s+pa|hindi\s+pa)\s+(ako|kami)\s+(nagbayad|nag\s*bayad|nakakabayad)\b/i,
        /\bcancel\s+(ko|na|order|the\s+order)\b/i,
        /\brefund\b/i,
        /\bnext\s+time\s+(na|nlng|na\s+lang)\b/i,
        /\bno\s+thanks?\b/i,
        /\bpass\s+(muna|ako|na\s+muna)\b/i,
        /\bhindi\s+(pa|na)\s+(po\s+)?muna\b/i,
        /\bhindi\s+pa\s+po\b/i,
        /\bhindi\s+muna\s+po\b/i,
        /\bwala\s+pa\s+po\b/i,
        /\bnot\s+yet\b/i,
        /\bmaybe\s+(next|later)\b/i
    ],
    offer: [
        /\bmagkano\b/i,
        /\bhow\s+much\b/i,
        /\bprice\b/i,
        /\bpresyo\b/i,
        /\bpackage\b/i,
        /\bpromo\b/i,
        /\binterested\s*(po|ako)?\b/i,
        /\bpaorder\b/i,
        /\bpa\s*avail\b/i,
        /\bpwede\s+po\s+bang\s+(paorder|mag-order|umorder|avail|magpa)/i,
        /\bgusto\s+ko\s+(po\s+)?(ng|mag|magpa)/i,
        /\bi\s+want\s+to\s+(order|avail)\b/i,
        /\bano\s+(yung|ung)\s+(details|package|price)\b/i
    ],
    pendingBuyer: [
        /\b(kapag|pag)\s+(may|meron)\s+(pera|money|budget|sweldo)\b/i,
        /\bwait\s+ko\s+(na\s+)?(lang|lng)\s+(sahod|salary|sweldo)\b/i,
        /\bi\s+will\s+(pay|order)\s+(later|tomorrow|next\s+week)\b/i,
        /\bnext\s+(week|month)\s+(po\s+)?(na|nlng)/i,
        /\bmamaya\s+(po\s+)?(ako\s+)?(magbabayad|babayaran|magbayad)\b/i,
        /\bbukas\s+(ko\s+)?(na\s+)?(babayaran|magbabayad)\b/i
    ]
};

const GREETING_ONLY = [
    /^(hi|hello|hey|good\s*(am|pm|day|morning|afternoon|evening)|musta|kamusta|hii+|hello+|elo|pwd|pde|pwede)\b[\s!.,?]*$/i,
    /^[\p{Emoji_Presentation}\p{Extended_Pictographic}\s]+$/u
];

// Payment-denial phrases that contain "bayad"/"paid" but mean NO payment.
const DENIAL_OVERRIDE = [
    /\bwala\s+(akong|kaming|kung)\s+(pang?\s*)?(bayad|pera)\b/i,
    /\bwalang\s+(pambayad|pera)\b/i,
    /\bmagkano\s+(ang|yung|ung)?\s*(bayad|payment)\b/i,
    /\bhow\s+much\s+(is\s+)?(the\s+)?(bayad|payment)\b/i,
    /\bbayad\s*(dito|po\s*ba|ba)\s*\?/i,
    /\bilan\s+(po\s+)?(ang\s+)?(bayad|payment)\b/i,
    /\bif\s+(i|we)\s+(pay|paid)\b/i,
    /\bkapag\s+(nagbayad|nag\s*bayad|paid)\b/i,
    /\bpag\s+nagbayad\b/i,
    /\bwhen\s+i\s+pay\b/i,
    /\bbasta\s+walang\s+bayad\b/i,
    /\bwalang\s+bayad\b/i
];

function readJsonl(file) {
    const rows = [];
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (line.trim()) rows.push(JSON.parse(line));
    }
    return rows;
}

async function readJsonlBig(file) {
    const rows = [];
    const rl = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
    for await (const line of rl) {
        if (line.trim()) rows.push(JSON.parse(line));
    }
    return rows;
}

function matchAny(text, patterns) {
    for (const rx of patterns) {
        const m = rx.exec(text);
        if (m) return m[0];
    }
    return null;
}

function snippet(text, match, len = 70) {
    const i = text.toLowerCase().indexOf(match.toLowerCase());
    if (i < 0) return text.slice(0, len);
    const start = Math.max(0, i - 25);
    return (start > 0 ? '…' : '') + text.slice(start, start + len).replace(/\s+/g, ' ').trim();
}

async function main() {
    const convs = readJsonl(path.join(DIR, 'conversations.jsonl'));
    const msgs = await readJsonlBig(path.join(DIR, 'messages.jsonl'));
    console.log(`conversations: ${convs.length}, messages: ${msgs.length}`);

    const byConv = new Map();
    for (const m of msgs) {
        if (!byConv.has(m.conversation_id)) byConv.set(m.conversation_id, []);
        byConv.get(m.conversation_id).push(m);
    }
    for (const list of byConv.values()) list.sort((a, b) => (a.created_time < b.created_time ? -1 : 1));

    const results = [];
    let noMessages = 0;

    for (const conv of convs) {
        const list = byConv.get(conv.conversation_id) || [];
        const base = {
            conversation_id: conv.conversation_id,
            psid: conv.psid,
            name: conv.participant_name,
            updated_time: conv.updated_time,
            message_count: list.length
        };
        if (list.length === 0) {
            noMessages++;
            results.push({ ...base, verdict: 'no_data', evidence: [] });
            continue;
        }

        const ev = [];
        let score = 0;
        let isCustomer = false;
        let customerSends = 0;
        let lastActivity = null;
        let pageAskedForPayment = null; // timestamp of the latest explicit payment request

        const DEBUG_CONV = process.env.DEBUG_CONV || null;
        for (const m of list) {
            const fromPage = m.from === FB_PAGE_ID;
            const text = (m.text || '').trim();
            if (DEBUG_CONV && conv.conversation_id === DEBUG_CONV && text && !fromPage) console.log('DBG', m.created_time, '|', JSON.stringify(text.slice(0, 60)));

            if (!text) {
                // attachment-only message: after the page requested payment, a
                // customer attachment is almost always the GCash receipt
                if (!fromPage && pageAskedForPayment && (Date.parse(m.created_time) - Date.parse(pageAskedForPayment)) < 48 * 3600 * 1000) {
                    score += 6;
                    ev.push({ who: 'customer', kind: 'receipt_attachment', quote: '[attachment after payment request]', at: m.created_time });
                    pageAskedForPayment = null; // one receipt per request
                }
                continue;
            }
            if (GREETING_ONLY.some(rx => rx.test(text))) continue;
            lastActivity = m.created_time;

            if (!fromPage) {
                isCustomer = true;
                customerSends++;

                if (matchAny(text, P.transferRequest)) {
                    score += 6; ev.push({ who: 'customer', kind: 'transfer_initiated', quote: 'Messenger transfer request', at: m.created_time }); continue;
                }

                const denial = matchAny(text, P.notBuyer);
                const denialOverride = matchAny(text, DENIAL_OVERRIDE);
                const paid = matchAny(text, P.customerPaid);
                if (denial && !denialOverride && !(paid && !denialOverride)) {
                    score -= 6; ev.push({ who: 'customer', kind: 'negative', quote: snippet(text, denial), at: m.created_time }); continue;
                }
                if (paid && !denialOverride) {
                    score += 10; ev.push({ who: 'customer', kind: 'paid', quote: snippet(text, paid), at: m.created_time }); continue;
                }
                if (denialOverride) {
                    // a question like "magkano ang bayad" — mild interest
                    score += 2; ev.push({ who: 'customer', kind: 'interest', quote: snippet(text, denialOverride), at: m.created_time }); continue;
                }
                const m2 = matchAny(text, P.customerReceived);
                if (m2) { score += 6; ev.push({ who: 'customer', kind: 'received', quote: snippet(text, m2), at: m.created_time }); continue; }
                const m3 = matchAny(text, P.customerThanks);
                if (m3 && !/\bwala\b|\bpero\b|\bhindi\b|\bno\b|\bnot\b/i.test(text)) {
                if (DEBUG_CONV && conv.conversation_id === DEBUG_CONV) console.log('DBG-THANKS-BRANCH', m3 ? 'has-m3' : 'no-m3', 'blocked=' + String(!(!/\bwala\b|\bpero\b|\bhindi\b|\bno\b|\bnot\b/i.test(text))));
                    if (DEBUG_CONV && conv.conversation_id === DEBUG_CONV) console.log('DBG-THANKS-PLUS', JSON.stringify(text.slice(0,50)));
                    ev.push({ who: 'customer', kind: 'thanks', quote: snippet(text, m3), at: m.created_time }); continue;
                }
                if (m3) {
                    // "thanks" inside a refusal — log as negative instead
                    score -= 2;
                    ev.push({ who: 'customer', kind: 'negative', quote: snippet(text, m3), at: m.created_time }); continue;
                }
                const mp = matchAny(text, P.pendingBuyer);
                if (mp) { score += 1; ev.push({ who: 'customer', kind: 'pending', quote: snippet(text, mp), at: m.created_time }); continue; }
                const mo = matchAny(text, P.offer);
                if (mo) { score += 2; ev.push({ who: 'customer', kind: 'interest', quote: snippet(text, mo), at: m.created_time }); continue; }
            } else {
                if (matchAny(text, P.pageOrderRequest)) {
                    score += 8; ev.push({ who: 'page', kind: 'payment_requested', quote: snippet(text, text.slice(0, 45)), at: m.created_time });
                    pageAskedForPayment = m.created_time;
                    continue;
                }
                const m1 = matchAny(text, P.pagePaymentConfirm);
                if (m1) { score += 12; ev.push({ who: 'page', kind: 'payment_confirmed', quote: snippet(text, m1), at: m.created_time }); continue; }
                if (/\b(gcash|payment|down\s*payment|dp|bayad)\b/i.test(text) && /\b(send|screenshot|receipt|sa\s+number|dito|napo|na\s+po)\b/i.test(text)) {
                    pageAskedForPayment = m.created_time;
                }
            }
        }

        // Transfer requests are weak alone (customers tap the page's payment QR without
        // paying). If the page started or delivered work after a transfer, the payment
        // must have landed: treat as strong buyer evidence.
        let fulfillmentAfterTransfer = false;
        const lastTransferAt = [...ev].reverse().find(e => e.kind === 'transfer_initiated');
        if (lastTransferAt) {
            fulfillmentAfterTransfer = list.some(m =>
                m.from === FB_PAGE_ID &&
                m.created_time > lastTransferAt.at &&
                m.text &&
                /(editing\s+(na|napo|na\s+po)|nag\s*editing|gumagawa\s+(na|napo|na\s+po)|ginagawa\s+(na|napo)|deliver(ed|ing)?|nareceive|received|noted\s+po|sending\s+(na|napo)|start\s+(ko\s+)?na\s+(po\s+)?(ang|na)|(ito|eto)\s+(na\s+)?po\s+(yung|ung|ang)|here\s+(po\s+)?(yung|ung|ang))/i.test(m.text) &&
                /(video|output|file|poster|pic|picture|link|revision|render|final)/i.test(m.text) &&
                !/(rates?|price|presyo|magkano|packages?|promo)/i.test(m.text) &&
                !/^(proceed|dp\s+to\s+proceed|sir\?|ma'am\?)|\?\s*$/i.test(m.text.trim())
            );
            if (fulfillmentAfterTransfer) {
                score += 12;
                ev.push({ who: 'page', kind: 'fulfilled_after_transfer', quote: 'page started/delivered work after transfer request', at: lastTransferAt.at });
            }
        }

        // Decisive evidence beats accumulated weak signals: a long curious chat
        // with many 'thanks'/'magkano' must not outscore one clear payment.
        const strongKinds = new Set(['paid', 'payment_confirmed']);
        const hasStrong = ev.some(e => strongKinds.has(e.kind));
        const hasTransferFulfilled = ev.some(e => e.kind === 'fulfilled_after_transfer');
        const hasAnyPaymentAct = ev.some(e => ['paid', 'payment_confirmed', 'receipt_attachment', 'transfer_initiated', 'received'].includes(e.kind));

        let verdict;
        if (hasStrong || hasTransferFulfilled) verdict = 'buyer';
        else if (score >= 9 && hasAnyPaymentAct) verdict = 'likely_buyer';
        else if (score >= 2 && isCustomer) verdict = 'prospect';
        else if (!isCustomer) verdict = 'page_only';
        else verdict = 'unclear';

        results.push({
            ...base,
            verdict,
            score,
            last_activity: lastActivity,
            is_customer: isCustomer,
            evidence: ev.sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, 8)
        });
    }

    const counts = {};
    for (const r of results) counts[r.verdict] = (counts[r.verdict] || 0) + 1;
    console.log('verdicts:', JSON.stringify(counts), '| no messages:', noMessages);

    fs.writeFileSync(path.join(DIR, 'analysis.json'), JSON.stringify({
        page_id: FB_PAGE_ID,
        generated_at: new Date().toISOString(),
        counts,
        results
    }, null, 1));
    console.log('wrote', path.join(DIR, 'analysis.json'));
}

main().catch(e => { console.error('FATAL', e); process.exit(1); });
