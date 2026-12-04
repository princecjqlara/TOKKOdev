// Build a reviewable candidate from HEAD plus an explicit application-only allowlist.
// No credentials, export-retention edits, or pending SQL are copied.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
const files = [
 'src/app/api/campaigns/route.ts','src/app/api/campaigns/route.test.ts',
 'src/app/api/cron/campaign-loop/route.ts',
 'src/app/api/pages/[pageId]/contacts/route.ts','src/app/api/pages/[pageId]/contacts/route.test.ts',
 'src/app/api/pages/[pageId]/stats/route.ts','src/app/api/pages/[pageId]/stats/route.test.ts',
 'src/app/api/pages/route.ts','src/app/api/pages/route.test.ts',
 'src/app/dashboard/7-day-contacts/page.tsx','src/app/dashboard/page.tsx',
 'src/lib/contact-selection-cursor.ts','src/lib/ai.ts','src/lib/campaign-send.ts','src/lib/facebook.ts',
 'src/lib/operation-telemetry.ts','src/lib/operation-telemetry.test.ts','src/lib/database-request.ts',
 'src/lib/supabase.ts','src/lib/supabase-browser.ts',
 'src/lib/campaign-recipient-queue.ts',
 'src/lib/__tests__/campaign-send.test.ts','src/lib/__tests__/dashboard-loading.test.ts',
 'src/lib/__tests__/facebook-pages.test.ts'
];
const root = process.cwd();
const destination = path.resolve(root, '.worktrees', `performance-release-${Date.now()}`);
fs.mkdirSync(destination, { recursive: true });
const archive = path.join(destination, 'base.tar');
execFileSync('git', ['archive', '--format=tar', '-o', archive, 'HEAD']);
execFileSync('tar', ['-xf', archive, '-C', destination]);
fs.unlinkSync(archive);
const manifest = files.map(file => {
 const bytes = fs.readFileSync(path.join(root, file));
 const target = path.join(destination, file);
 fs.mkdirSync(path.dirname(target), { recursive: true });fs.writeFileSync(target, bytes);
 return { file, sha256: createHash('sha256').update(bytes).digest('hex') };
});
fs.writeFileSync(path.join(destination, 'release-manifest.json'), JSON.stringify({
 base: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), files: manifest
}, null, 2));
fs.symlinkSync(path.join(root, 'node_modules'), path.join(destination, 'node_modules'), 'junction');
console.log(destination);
