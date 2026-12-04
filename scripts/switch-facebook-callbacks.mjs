import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const {productionOrigin} = JSON.parse(await fs.readFile('config/deployment.json','utf8'));
const callback = productionOrigin + '/api/facebook/webhook';
assert.equal(process.env.FACEBOOK_WEBHOOK_URL, callback);
assert.equal(process.argv[2], '--apply');
const challenge = randomUUID();
const verify = process.env.FACEBOOK_WEBHOOK_VERIFY_TOKEN;
assert(verify && process.env.FACEBOOK_CLIENT_ID && process.env.FACEBOOK_CLIENT_SECRET);
const verification = new URL(callback);
verification.search = new URLSearchParams({'hub.mode':'subscribe','hub.verify_token':verify,'hub.challenge':challenge});
const headers = {Authorization:'Bearer '+process.env.FACEBOOK_CLIENT_ID+'|'+process.env.FACEBOOK_CLIENT_SECRET};
const endpoint = version => 'https://graph.facebook.com/'+version+'/'+encodeURIComponent(process.env.FACEBOOK_CLIENT_ID)+'/subscriptions';
async function subscriptions() {
 const r=await fetch(endpoint('v24.0'),{headers});assert(r.ok);
 return (await r.json()).data;
}
try {
 const check=await fetch(verification,{redirect:'error'});assert(check.ok && await check.text()===challenge,'Webhook verification failed');
 const before=await subscriptions();
 await fs.mkdir('.vercel/backups',{recursive:true});
 await fs.writeFile('.vercel/backups/meta-callbacks-'+Date.now()+'.json',JSON.stringify(before),{flag:'wx'});
 for(const s of before.filter(x=>['page','permissions'].includes(x.object))) {
  if(s.callback_url===callback)continue;
  assert(['veosystem.vercel.app','tokkobeta.vercel.app'].includes(new URL(s.callback_url).hostname));
  const versions=[...new Set(s.fields.map(f=>f.version))];assert.equal(versions.length,1);
  const fields=s.fields.map(f=>f.name);
  const result=await fetch(endpoint(versions[0]),{method:'POST',headers,body:new URLSearchParams({
   object:s.object,callback_url:callback,verify_token:verify,fields:fields.join(','),include_values:'true'
  })});
  const body=await result.json();
  if(!result.ok)throw Error('Meta rejected '+s.object+' subscription: '+result.status+' / '+body.error?.code+' / '+body.error?.message);
  const updated=(await subscriptions()).find(x=>x.object===s.object);
  assert.equal(updated.callback_url,callback);
  assert.deepEqual(updated.fields.map(f=>f.name).sort(),fields.sort());
  console.log('Verified',s.object,'subscription and',fields.length,'fields');
 }
}catch(error){console.error(error.message.replaceAll(verify,'[redacted]').replaceAll(process.env.FACEBOOK_CLIENT_SECRET,'[redacted]'));process.exitCode=1;}
