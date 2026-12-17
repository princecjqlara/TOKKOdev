import { rolldown } from 'rolldown';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../',import.meta.url));
const bundle = await rolldown({
    cwd:root, input:'scripts/worker/bulk.ts', platform:'node',
    resolve:{alias:{'@':resolve(root,'src')}},
    external:id => id === '@supabase/supabase-js' || id.startsWith('node:'),
    onLog(level, log, handler) {
        if (log.code === 'UNRESOLVED_IMPORT') throw Error(log.message);
        handler(level,log);
    }
});
try {
    await bundle.write({ format:'esm', file:resolve(root,'.vercel/bulk-worker.mjs') });
} finally { await bundle.close(); }
