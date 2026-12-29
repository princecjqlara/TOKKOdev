import {strict as assert} from 'node:assert';
import {authenticate,readManifest} from './backup-pair.mjs';
import path from 'node:path';
import fs from 'node:fs';
// Read-only with respect to the source. A separate, temporary directory
// contains only a protected key copy, manifest and truncated ciphertext.
const id=process.argv[2];
assert.match(id,/^pair-\d+$/);
const root=path.resolve('.vercel/private-backups');
const source=path.join(root,id);
const items=readManifest(source);
assert.equal(items.length,5);
const dir=path.join(root,'pair-'+Date.now());
fs.mkdirSync(dir);
try{
    assert.throws(()=>readManifest(dir));
    fs.copyFileSync(path.join(source,'key.dpapi'),path.join(dir,'key.dpapi'),fs.constants.COPYFILE_EXCL);
    const body=JSON.parse(fs.readFileSync(path.join(source,'manifest.json')));
    body.items.pop();
    fs.writeFileSync(path.join(dir,'manifest.json'),JSON.stringify(body),{flag:'wx'});
    assert.throws(()=>readManifest(dir));
    const item=items.find(x=>x.name==='db2-meta');
    const data=fs.readFileSync(path.join(source,'db2-meta.aes'));
    fs.writeFileSync(path.join(dir,'db2-meta.aes'),data.subarray(0,data.length-1),{flag:'wx'});
    await assert.rejects(authenticate(dir,item));
    data[0]^=1;
    fs.writeFileSync(path.join(dir,'db2-meta.aes'),data);
    await assert.rejects(authenticate(dir,item));
    await authenticate(source,item);
    console.log('PASS missing and incomplete manifests, truncated archive, corruption, valid retry');
}finally{
    for(const name of ['manifest.json','key.dpapi','db2-meta.aes'])fs.rmSync(path.join(dir,name),{force:true});
    fs.rmdirSync(dir);
}
