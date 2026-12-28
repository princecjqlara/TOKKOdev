// Build the separate Supabase maintenance function. No credentials or deployment.
import {rolldown} from 'rolldown';
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const folder=resolve(root,'.vercel/horizontal-edge/supabase/functions/horizontal-balance');
const driver='npm:pg@8.23.0';
const bundle=await rolldown({
    cwd:root,input:'supabase/functions/horizontal-balance/index.ts',platform:'neutral',
    external:id=>[driver,'node:crypto'].includes(id),
    onLog(level,log,handler){
        if(log.code==='UNRESOLVED_IMPORT')throw new Error(log.message);
        handler(level,log);
    }
});
try{
    const {output}=await bundle.generate({format:'esm'});
    if(output.length!==1||output[0].type!=='chunk')throw Error('Unexpected function output');
    const {code,imports}=output[0];
    if(imports.length!==2||![driver,'node:crypto'].every(id=>imports.includes(id))||
        !['Deno.serve','TOKKO_BALANCE_ENABLED','take_balance_request','timingSafeEqual'].every(x=>code.includes(x))||
        /sb_secret_[\w-]{16}|postgres(ql)?:\/\/|process\.env/.test(code))throw Error('Unexpected Edge bundle');
    await mkdir(folder,{recursive:true});
    await writeFile(resolve(folder,'index.ts'),code);
    console.log('Built horizontal-balance',Buffer.byteLength(code),'bytes');
}finally{await bundle.close()}
