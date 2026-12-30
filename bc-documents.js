'use strict';
// The cache is restricted to the two signed-off public HTML documents.
// It never reads or writes the connected account store.
const origin='https://daita1421.github.io',scope='/fx-risk-manager/',revision='c06fc70a70ab0c2e764c86f1ae9c1c9678662f9c56621c6ee36814b5dab311df',prefix='fx-bc-manual-v1:',name=prefix+revision;
const root=origin+scope;
const documents=new Map([[scope,'0e20033ba3d130be2dafe52b0b8635538f92bb442b9d5aacd4497ef0030fe2b0'],[scope+'manual/','5a9a3e7f5699cd7a120b5ba88fe91599bd433504cf5b29b536ca1443859bfaae']]);
async function verified(response,address,expected){
 if(!response||response.status!==200||response.redirected||response.type!=='basic'||response.url!==address||
    !/^text\/html(?:;|$)/i.test(response.headers.get('content-type')||''))return false;
 const bytes=await response.clone().arrayBuffer();
 const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
 return hash===expected;
}
self.addEventListener('install',event=>event.waitUntil((async()=>{
 if(self.location.origin!==origin||self.registration.scope!==root)throw Error('wrong scope');
 const docs=await Promise.all([...documents].map(async([path,hash])=>{
  const url=origin+path;
  const r=await fetch(url,{cache:'no-store',credentials:'omit',redirect:'error',referrerPolicy:'no-referrer'});
  if(!await verified(r,url,hash))throw Error('incomplete update');
  return [url,r];
 }));
 const c=await caches.open(name);
 await Promise.all(docs.map(([url,r])=>c.put(url,r)));
 if(!self.registration.active)await self.skipWaiting();
})()));
self.addEventListener('activate',event=>event.waitUntil((async()=>{
 await self.clients.claim();
 for(const old of await caches.keys())if(old!==name&&old.startsWith(prefix)&&/^[a-f0-9]{64}$/.test(old.slice(prefix.length)))await caches.delete(old);
})()));
self.addEventListener('fetch',event=>{
 const r=event.request;
 if(r.mode!=='navigate'||r.method!=='GET'||r.headers.has('Authorization'))return;
 const u=new URL(r.url);
 if(u.origin!==origin||u.username||u.password)return;
 const path=u.pathname===scope+'index.html'?scope:u.pathname;
 if(!documents.has(path)||u.search&&(path!==scope||!/^\?broker=(?:original|b-[a-z0-9-]{12,70})$/.test(u.search)))return;
 event.respondWith((async()=>{
  const ctrl=new AbortController(),timer=setTimeout(()=>ctrl.abort(),7000);
  try{
   const res=await fetch(r,{signal:ctrl.signal,cache:'no-cache'});
   if(res.status>=400&&res.status<500)return res;
   if(await verified(res,u.href,documents.get(path)))return res;
  }catch{}finally{clearTimeout(timer)}
  const stored=await (await caches.open(name)).match(origin+path);
  if(await verified(stored,origin+path,documents.get(path)))return stored;
  // Never accept an unchecked document if a download or update is partial.
  return new Response('画面の保存を確認できません。通信を確認し、同じアプリの画面を全て閉じてから開き直してください。データ消去は不要です。',{status:503,headers:{'content-type':'text/plain;charset=utf-8','cache-control':'no-store'}});
 })());
});
