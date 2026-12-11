const trusted = new Set(['52.89.214.238','34.212.75.30','54.218.53.128','52.32.178.7']);
const dateTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const max = 4096;
const reply = (data, status=200, extra={}) => new Response(data === null ? null : JSON.stringify(data), {status, headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff', ...extra}});
function matches(a,b) {
  if(typeof a !== 'string' || typeof b !== 'string' || b.length < 32 || a.length !== b.length) return false;
  let diff=0;
  for(let i=0;i<a.length;i++) diff |= a.charCodeAt(i)^b.charCodeAt(i);
  return diff === 0;
}
async function body(req) {
  const reader=req.body?.getReader();
  if(!reader) throw Error('empty');
  let size=0,text='';
  const decoder=new TextDecoder('utf-8',{fatal:true});
  for(;;){
    const {done,value}=await reader.read();
    if(done) break;
    size+=value.length;
    if(size>max){ await reader.cancel(); throw Error('size'); }
    text+=decoder.decode(value,{stream:true});
  }
  return JSON.parse(text+decoder.decode());
}
const tidy=(s,n)=>typeof s==='string'?s.trim().slice(0,n):'';
function normalize(j,now) {
  if(!j || Array.isArray(j) || typeof j!=='object') return null;
  const s=tidy(j.symbol,70),t=tidy(j.timeframe,12),m=tidy(j.message,240),f=tidy(j.fired_at,30);
  if(!/^[A-Za-z0-9_!.:-]{1,70}$/.test(s) || !/^[a-zA-Z0-9]{1,12}$/.test(t) || !m || !dateTime.test(f)) return null;
  const ms=Date.parse(f);
  if(!Number.isFinite(ms)||ms>now+300000||ms<now-86400000) return null;
  return [new Date(now).toISOString(),new Date(ms).toISOString(),s,t,m];
}
export default { async fetch(req,env) {
  const url=new URL(req.url), method=req.method, origin=req.headers.get('Origin');
  const cors=origin && origin===env.APP_ORIGIN ? {'Access-Control-Allow-Origin':origin,'Vary':'Origin'} : {};
  if(url.protocol!=='https:') return reply(null,404);
  try{
    if(url.pathname==='/api/alerts'){
      if(!origin || origin!==env.APP_ORIGIN) return reply(null,403);
      if(method==='OPTIONS') return reply(null,204,{...cors,'Access-Control-Allow-Methods':'GET','Access-Control-Allow-Headers':'Authorization'});
      if(method!=='GET') return reply(null,405,cors);
      const auth=req.headers.get('Authorization');
      if(!auth?.startsWith('Bearer ')||!matches(auth.slice(7),env.ALERT_READ_TOKEN)) return reply(null,401,cors);
      const after=new Date(Date.now()-30*86400000).toISOString();
      const result=await env.DB.prepare('SELECT id,received_at,fired_at,symbol,timeframe,message FROM alerts WHERE received_at>=? ORDER BY id DESC LIMIT 100').bind(after).all();
      return reply({alerts:result.results},200,cors);
    }
    if(method==='POST'&& url.pathname.startsWith('/tv/') && matches(url.pathname.slice(4),env.ALERT_INGEST_KEY) && trusted.has(req.headers.get('CF-Connecting-IP'))){
      if(!/^application\/json(?:\s*;|$)/i.test(req.headers.get('Content-Type')??'')) return reply(null,415);
      if(Number(req.headers.get('Content-Length'))>max) return reply(null,413);
      const now=Date.now(); let record;
      try{record=normalize(await body(req),now);}catch{return reply(null,400);}
      if(!record) return reply(null,400);
      const cutoff=new Date(now-30*86400000).toISOString();
      await env.DB.batch([
        env.DB.prepare('DELETE FROM alerts WHERE received_at<?').bind(cutoff),
        env.DB.prepare('INSERT OR IGNORE INTO alerts(received_at,fired_at,symbol,timeframe,message) VALUES (?,?,?,?,?)').bind(...record)
      ]);
      return reply(null,204);
    }
    return reply(null,404);
  }catch{return reply(null,503,cors);}
}};
