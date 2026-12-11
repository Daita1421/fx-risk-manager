const {test}=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {readFileSync}=require('node:fs');
const {chromium,devices}=require('playwright');
const db=new DatabaseSync(':memory:');
db.exec(readFileSync('alert-service/schema.sql','utf8'));
const exec=b=>db.prepare(b.sql).run(...b.args);
const prepare=sql=>({bind:(...args)=>({sql,args,all:async()=>({results:db.prepare(sql).all(...args)})})});
const DB={prepare,batch:async a=>db.exec('BEGIN')||(()=>{try{a.forEach(exec);db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}})()};
const APP_ORIGIN='https://app.example.test', ORIGIN='https://inbox.example.test', ALERT_INGEST_KEY='i'.repeat(40), ALERT_READ_TOKEN='r'.repeat(40);
const env={DB,APP_ORIGIN,ALERT_INGEST_KEY,ALERT_READ_TOKEN};
const req=(p,o)=>new Request(ORIGIN+p,o);
function tv(message,{ip='52.89.214.238',at=new Date(Date.now()-2000).toISOString(),key=ALERT_INGEST_KEY}={}){
 return req('/tv/'+key,{method:'POST',headers:{'Content-Type':'application/json','CF-Connecting-IP':ip},body:JSON.stringify({symbol:'OANDA:USDJPY',timeframe:'5',message,fired_at:at})});
}
const get=(origin=APP_ORIGIN,auth='Bearer '+ALERT_READ_TOKEN)=>req('/api/alerts',{headers:{Origin:origin,Authorization:auth}});
test('受信順（発動時刻順とは区別）、重複、認証、CORS',async()=>{
 const worker=(await import('../alert-service/worker.mjs')).default;
 const first=tv('先着',{at:new Date(Date.now()-1000).toISOString()});
 const second=tv('後着',{at:new Date(Date.now()-3000).toISOString()});
 assert.equal((await worker.fetch(first,env)).status,204);
 assert.equal((await worker.fetch(second.clone(),env)).status,204);
 assert.equal((await worker.fetch(second,env)).status,204);
 assert.equal((await worker.fetch(tv('拒否',{key:'wrong'}),env)).status,404);
 assert.equal((await worker.fetch(tv('拒否',{ip:'192.0.2.1'}),env)).status,404);
 assert.equal((await worker.fetch(get('https://other.example'),env)).status,403);
 assert.equal((await worker.fetch(get(APP_ORIGIN,'Bearer wrong'),env)).status,401);
 assert.equal((await worker.fetch(get(APP_ORIGIN,ALERT_READ_TOKEN),env)).status,401);
 const response=await worker.fetch(get(),env);
 assert.equal(response.headers.get('Access-Control-Allow-Origin'),APP_ORIGIN);
 assert.equal(response.headers.get('Cache-Control'),'private, no-store');
 const {alerts}=await response.json();
 assert.deepEqual(alerts.map(a=>a.message),['後着','先着']);
 assert.equal((await worker.fetch(tv('未来',{at:new Date(Date.now()+3600000).toISOString()}),env)).status,400);
});
test('スマホ幅のアプリから受信履歴を開く・並べて表示する・閉じる',async()=>{
 const browser=await chromium.launch({executablePath:process.env.FX_CHROMIUM_PATH||undefined});
 try{
 const page=await browser.newPage({...devices['Pixel 7'],viewport:{width:320,height:800}});
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/*',async route=>{
  const url=route.request().url();
  if(url===APP_ORIGIN+'/')return route.fulfill({contentType:'text/html; charset=utf-8',body:readFileSync('index.html','utf8')});
  if(url==='https://fx-alert-inbox.okumura-daita.workers.dev/api/alerts'){
   assert.equal(route.request().headers().authorization,'Bearer '+ALERT_READ_TOKEN);
   return route.fulfill({json:{alerts:[
   {id:1,symbol:'OANDA:USDJPY',timeframe:'5',message:'先着',received_at:'2026-12-11T12:00:00Z'},
   {id:2,symbol:'OANDA:USDJPY',timeframe:'5',message:'後着 <img src=x>',received_at:'2026-12-11T12:01:00Z'}
  ]},headers:{'Access-Control-Allow-Origin':APP_ORIGIN}});
  }
  return route.abort();
 });
 await page.goto(APP_ORIGIN);
 await page.locator('#tvAlertOpen').tap();
 await page.locator('#tvAlertToken').fill(ALERT_READ_TOKEN);
 await page.getByRole('button',{name:'履歴を読み込む'}).tap();
 await page.getByText('2件 ｜ 新着順').waitFor();
 const list=page.locator('#tvAlertList li');
 assert.deepEqual(await list.locator('span').allTextContents(),['後着 <img src=x>','先着']);
 assert.equal(await list.locator('img').count(),0);
 assert.match(await list.first().locator('time').textContent(),/21:01:00/);
 assert.equal(await page.locator('#tvAlertDialog').evaluate(e=>e.scrollWidth<=e.clientWidth),true);
 await page.getByRole('button',{name:'閉じる',exact:true}).tap();
 await page.locator('#tvAlertOpen').tap();
 assert.equal(await page.locator('#tvAlertList li').count(),0);
 assert.equal(await page.locator('#tvAlertToken').inputValue(),'');
 assert.deepEqual(errors,[]);
 }finally{await browser.close();}
});
