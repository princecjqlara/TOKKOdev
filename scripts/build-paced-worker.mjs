// Build a self-contained Deno entrypoint from the same TypeScript as Vercel.
// Only the pinned SDK and built-in Node modules stay external.
import { rolldown } from 'rolldown';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../',import.meta.url));
const imports = process.argv.includes('--imports');
const workers = imports ? ['tokko-import-v1'] : JSON.parse(await readFile(resolve(root,'config/pace-workers.json'),'utf8'));
if (!workers.length || new Set(workers).size !== workers.length ||
    workers.some(name => !imports && !/^tokko-paced(-[a-z])?-v1$/.test(name))) throw Error('Invalid worker list');
const {version} = JSON.parse(await readFile(resolve(root,'node_modules/@supabase/supabase-js/package.json'),'utf8'));
const sdk = '@supabase/supabase-js';
const bundle = await rolldown({
    cwd:root, input:imports ? 'scripts/edge/import.ts' : 'scripts/edge/pace.ts', platform:'neutral',
    resolve:{alias:{'@':resolve(root,'src')}},
    external:id=>id===sdk || id==='crypto' || id.startsWith('node:'),
    transform:{define:{'process.env.VERCEL':'undefined','process.env.OPERATION_TRACE_SAMPLE_RATE':'"0"'}},
    onLog(level, log, handler) {
        if (log.code==='UNRESOLVED_IMPORT') throw new Error(log.message);
        handler(level,log);
    }
});
try {
    const {output:files}=await bundle.generate({format:'esm',banner:'import process from "node:process"; import { Buffer } from "node:buffer";'});
    if(files.length!==1 || files[0].type!=='chunk') throw Error('Unexpected chunk count');
    const code=files[0].code.replaceAll('"'+sdk+'"','"npm:'+sdk+'@'+version+'"');
    if (!code.includes('npm:'+sdk+'@'+version) || /sb_secret_[\w-]{16}|postgres(ql)?:\/\/|require\(['"]crypto/.test(code)) throw Error('Check worker bundle');
    if (!code.includes(imports ? workers[0] : 'TOKKO_WORKER_INDEX')) throw Error('Missing worker identity');
    for (const [index,name] of workers.entries()) {
        const output=resolve(root,'.vercel/edge/supabase/functions',name);
        await mkdir(output,{recursive:true});
        await writeFile(resolve(output,'index.ts'),code.replaceAll('TOKKO_WORKER_INDEX', String(index)));
        console.log('Built',name,code.length,'bytes.');
    }
} finally {await bundle.close();}
