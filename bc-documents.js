'use strict';
// The cache is restricted to the two signed-off public HTML documents.
// It never reads or writes the connected account store.
const origin='https://daita1421.github.io',scope='/fx-risk-manager/',revision='b8136f3af4f050be5fe3ad8b35eecf2d7fc62b7d66843b36ffc12af8ed3ac370',prefix='fx-bc-manual-v1:',name=prefix+revision;
const root=origin+scope;
const documents=new Map([[scope,'2e585101391fbf2b5f7a653fa2790bbd0a041836028f09924a1b294cd2a5ecb5'],[scope+'manual/','3cdde063a696d7b657fba58e6c05133400b75d4b6c1c4fca71bbc418511b1d51']]);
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
