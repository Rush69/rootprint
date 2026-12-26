"use strict";
const http=require("http"),fs=require("fs"),path=require("path"),crypto=require("crypto");
const PORT=8080, GW=process.env.RP_GW_URL||""; // set in Sprite service env, never in source/repo
const INDEX="rootprint-mem", MODEL="llama-text-embed-v2";
const LEDGER=path.join(__dirname,"ledger.jsonl");
const PUBLIC_DIR=fs.realpathSync(path.join(__dirname,"public"));
const MAX_USER_MEM=25, CHECK_TTL_MS=15*60*1000, MAX_CHECKS=200;
const DECISIONS=["DO NOT FILE","WATCH","FILE","FILE (OVERRIDE)"];
const SEED=[
["KI-1042","Stale oracle in borrow()","Oracle price age unchecked: updatedAt read but never compared with block time before minting debt against a stale Chainlink price","High","Lending","known-issue","2026-11-18"],
["RP-0871","Price age unchecked, v1 audit","Stale oracle price accepted in borrow path, no staleness threshold on updatedAt","High","Lending","published","2026-10-30"],
["RP-0633","Liquidation uses cached price","Liquidation priced from cached oracle value without freshness check","High","Lending","published","2026-09-14"],
["RP-1105","Nonce reuse in signer","ECDSA nonce reuse in off-chain signer leaks private key from public signatures","Critical","Wallet","filed","2026-11-16"],
["RP-0990","API key alone moves funds","Trading API key can withdraw without wallet signature, no scope limit","Critical","Exchange","published","2026-10-02"],
["RP-1020","Fee rounding drains vault","Rounding down on fee shares lets repeated small deposits extract value","Medium","Vault","watch","2026-11-05"],
["RP-0912","Reentrancy in claim()","Claim sends ETH before zeroing balance, reentrant withdraw","High","Staking","published","2026-09-28"],
["RP-1150","Admin key single point","Single EOA owner can pause and upgrade proxy without timelock","Medium","Governance","watch","2026-12-01"],
["RP-0777","Flash loan price manipulation","Spot AMM price used as oracle, flash-loan manipulable in one block","Critical","Lending","known-issue","2026-08-19"],
["RP-1201","Signature replay across chains","Permit signature lacks chainId, replayable on fork","High","Bridge","filed","2026-12-10"],
["RP-0830","Integer overflow in reward math","Reward accumulator overflow wraps on large stake duration","Medium","Staking","published","2026-09-02"],
["RP-1240","Unchecked return on transfer","ERC20 transfer return value ignored, silent failure credits balance","Medium","Vault","watch","2026-12-15"]];

// Verdict scans ALL matches: a known-issue/published hit at >=0.60 anywhere
// in the top-k is the determinant, even if a watch/filed hit ranks above it.
// Invalid (non-finite) scores fail closed with an error, never FILE.
function strictScore(v){
  if(typeof v!=="number"||!Number.isFinite(v)){
    const e=new Error("invalid similarity score");e.code="INVALID_SCORE";throw e;}
  return v;
}
function verdict(matches){
  const ms=(matches||[]).map(m=>{
    const sim=strictScore(m&&m.similarity);
    return{...m,similarity:sim,status:String((m&&m.status)||"none").toLowerCase()};
  });
  const det=ms.find(m=>m.similarity>=0.60&&(m.status==="published"||m.status==="known-issue"));
  if(det)return{decision:"DO NOT FILE",tier:"High",similarity:det.similarity,determinant:det,
    reason:"Same root-cause family already "+(det.status==="known-issue"?"a Known Issue":"published")+" ("+det.id+"). Duplicate risk caps the score at 50% (sample policy)."};
  const filed=ms.find(m=>m.similarity>=0.60&&m.status==="filed");
  if(filed)return{decision:"WATCH",tier:"Medium",similarity:filed.similarity,determinant:filed,
    reason:"Already logged as filed ("+filed.id+"). Rootprint remembers this root cause; filing again would duplicate your own report."};
  const top=ms[0];
  if(top&&top.similarity>=0.40)return{decision:"WATCH",tier:"Medium",similarity:top.similarity,determinant:top,
    reason:"Close root-cause family in memory. Needs a demonstrably non-obvious mechanism before filing."};
  return{decision:"FILE",tier:"Low",similarity:top?top.similarity:0,determinant:top||null,
    reason:"No close root-cause match in governed memory. Duplicate gate clears; verify scope and PoC before filing."};
}
function keysOnSprite(){return Object.keys(process.env).filter(k=>/PINECONE|NEBIUS|API[_-]?KEY|SECRET|TOKEN|PRIVATE[_-]?KEY|^AWS_/i.test(k)).length;}
function cleanText(s,max){
  const stripped=String(s==null?"":s).replace(/[\u0000-\u0009\u000b-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g," ");
  return Array.from(stripped).slice(0,max).join("").trim();
}
// Exact-match guard: Pinecone is eventually consistent, so an immediate
// recheck of a just-logged FILE finding can miss its own upsert (~1 min).
// The ledger row persists a normalized-text hash; check compares against
// it first, so recheck is WATCH instantly and survives restarts.
function normalizeFinding(text){
  return String(text||"").normalize("NFKC").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
}
function findingHash(text){
  return crypto.createHash("sha256").update(normalizeFinding(text)).digest("hex");
}
function exactLoggedMatch(rows,text){
  const h=findingHash(text);
  for(let i=rows.length-1;i>=0;i--){
    const r=rows[i];
    if((r.decision==="FILE"||r.decision==="FILE (OVERRIDE)")&&r.findingHash===h)return r;
  }
  return null;
}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
// All gateway calls are idempotent (reads, search, upserts with fixed IDs),
// so retrying transient 502/503/504/network failures is safe. The Sprites
// gateway intermittently returns 502 "could not resolve the upstream target"
// (seen 26 Dec); retry with backoff instead of surfacing that to the user.
async function gw(p,opts){
  if(!GW)throw Object.assign(new Error("RP_GW_URL not configured"),{isGateway:true});
  const backoff=[800,2000];let lastErr=null;
  for(let attempt=0;attempt<3;attempt++){
    try{
      const r=await fetch(GW+p,{...(opts||{}),signal:AbortSignal.timeout(6000)});
      const t=await r.text();let j;try{j=JSON.parse(t)}catch(e){j={raw:t}}
      if(r.ok)return j;
      const err=new Error("pinecone "+r.status);err.status=r.status;err.isGateway=true;
      if(![502,503,504].includes(r.status))throw err;
      lastErr=err;
    }catch(e){
      if(e&&e.status&&![502,503,504].includes(e.status))throw e;
      e.isGateway=true;lastErr=e;
    }
    if(attempt<backoff.length)await sleep(backoff[attempt]);
  }
  throw lastErr||Object.assign(new Error("pinecone gateway unreachable"),{isGateway:true});
}
let seeded=false,seedPromise=null;
function seed(){
  if(seeded)return Promise.resolve();
  if(seedPromise)return seedPromise;
  seedPromise=(async()=>{
    const lines=SEED.map(s=>JSON.stringify({_id:s[0],text:s[1]+". Root cause: "+s[2],title:s[1],root_cause:s[2],severity:s[3],program_type:s[4],status:s[5],date:s[6],sample:"true"})).join("\n")+"\n";
    await gw(`/indexes/${INDEX}/records/namespaces/__default__/upsert`,{method:"POST",headers:{"Content-Type":"application/x-ndjson"},body:lines});
    seeded=true;
  })().catch(e=>{seedPromise=null;throw e;});
  return seedPromise;
}
// Fail closed: only a missing/empty ledger reads as []. A corrupt line must
// never silently reset history to LG-0001/GENESIS.
function ledgerRows(){
  let raw;
  try{raw=fs.readFileSync(LEDGER,"utf8");}
  catch(e){if(e.code==="ENOENT")return[];const err=new Error("ledger unreadable");err.code="LEDGER_CORRUPT";throw err;}
  if(!raw.trim())return[];
  return raw.trim().split("\n").filter(Boolean).map(l=>{
    let row;try{row=JSON.parse(l);}catch(e){const err=new Error("ledger corrupt");err.code="LEDGER_CORRUPT";throw err;}
    if(!row||typeof row!=="object"||typeof row.hash!=="string"||typeof row.id!=="string"){
      const err=new Error("ledger corrupt");err.code="LEDGER_CORRUPT";throw err;}
    return row;
  });
}
function appendLedger(e){
  const rows=ledgerRows(),prev=rows.length?rows[rows.length-1].hash:"GENESIS";
  const row={id:"LG-"+String(rows.length+1).padStart(4,"0"),ts:new Date().toISOString(),prev_hash:prev,...e};
  row.hash=crypto.createHash("sha256").update(JSON.stringify({...row,hash:undefined})).digest("hex");
  const fd=fs.openSync(LEDGER,"a");
  try{fs.writeSync(fd,JSON.stringify(row)+"\n");fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  return row;
}
const SEC_HEADERS={
  "Content-Security-Policy":"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options":"nosniff","X-Frame-Options":"DENY",
  "Referrer-Policy":"no-referrer",
  "Permissions-Policy":"camera=(), microphone=(), geolocation=()"};
function send(res,code,obj,extra){
  res.writeHead(code,{"Content-Type":"application/json; charset=utf-8",...SEC_HEADERS,...(extra||{})});
  res.end(JSON.stringify(obj));
}
function httpError(code,msg){const e=new Error(msg);e.httpCode=code;e.publicMsg=msg;return e;}
async function readJson(req){
  const ct=String(req.headers["content-type"]||"").toLowerCase();
  if(!ct.includes("application/json"))throw httpError(415,"application/json required");
  const cl=Number(req.headers["content-length"]);
  if(Number.isFinite(cl)&&cl>16384)throw httpError(413,"body too large");
  const chunks=[];let total=0;
  for await(const c of req){total+=c.length;
    if(total>65536){const e=httpError(413,"body too large");e.destroyAfter=true;throw e;}
    if(total<=16384)chunks.push(c);}
  if(total>16384)throw httpError(413,"body too large");
  let j;try{j=JSON.parse(Buffer.concat(chunks).toString("utf8")||"{}");}
  catch(e){throw httpError(400,"invalid JSON");}
  if(!j||typeof j!=="object"||Array.isArray(j))throw httpError(400,"JSON object required");
  return j;
}
function originOk(req){
  const origin=req.headers.origin;if(!origin)return true;
  try{return new URL(origin).host===req.headers.host;}catch(e){return false;}
}
// Server-issued single-use checkIds bind /api/log to a real /api/check, so
// similarity/topMatch are server-owned and logs cannot be forged by curl.
const checks=new Map();
function issueCheck(data){
  const now=Date.now();
  for(const[k,v]of checks)if(v.expires<now)checks.delete(k);
  while(checks.size>=MAX_CHECKS)checks.delete(checks.keys().next().value);
  const id=crypto.randomUUID();
  checks.set(id,{...data,expires:now+CHECK_TTL_MS});
  return id;
}
function takeCheck(id){
  if(typeof id!=="string")return null;
  const v=checks.get(id);if(!v)return null;
  checks.delete(id);
  return v.expires<Date.now()?null:v;
}
function peekCheck(id){
  if(typeof id!=="string")return null;
  const v=checks.get(id);
  return v&&v.expires>=Date.now()?v:null;
}
// Abuse caps, judge-friendly: 10 checks/min/IP, 4 concurrent, 300/day global.
const rateMap=new Map();let inFlight=0,dayKey="",dayCount=0;
function pruneRateMap(now){
  // Snapshot first: delete+set (LRU refresh) during live Map iteration
  // would revisit re-inserted keys forever.
  for(const[ip,hits]of[...rateMap]){
    const fresh=hits.filter(t=>now-t<60000);
    rateMap.delete(ip);
    if(fresh.length)rateMap.set(ip,fresh);}
  while(rateMap.size>500)rateMap.delete(rateMap.keys().next().value);
}
function rateGate(req){
  // Only Fly's own client-ip header is trusted; X-Forwarded-For is spoofable.
  // Presence only, never the value: proves per-judge rate limiting works
  // behind the sprites.app proxy (checked in service logs 26 Dec 2026).
  console.log("check fly-client-ip:",req.headers["fly-client-ip"]?"present":"absent");
  const ip=String(req.headers["fly-client-ip"]||req.socket.remoteAddress||"unknown").trim();
  const now=Date.now(),today=new Date().toISOString().slice(0,10);
  pruneRateMap(now);
  if(today!==dayKey){dayKey=today;dayCount=0;}
  if(dayCount>=300)throw httpError(429,"daily check cap reached — demo protection, try tomorrow");
  if(inFlight>=4)throw httpError(429,"busy — retry in a few seconds");
  const hits=(rateMap.get(ip)||[]).filter(t=>now-t<60000);
  if(hits.length>=10)throw httpError(429,"rate limit — wait a minute");
  hits.push(now);rateMap.delete(ip);rateMap.set(ip,hits);dayCount++;inFlight++;
  const release=()=>{inFlight=Math.max(0,inFlight-1);};
  // A gateway failure must not burn the daily demo budget.
  release.refundDay=()=>{dayCount=Math.max(0,dayCount-1);};
  return release;
}
let healthCache=null,healthAt=0,healthPromise=null;
function ledgerState(){
  try{return{ledgerRows:ledgerRows().length,ledgerOk:true};}
  catch(e){return{ledgerRows:null,ledgerOk:false};}
}
async function health(){
  const now=Date.now(),ttl=healthCache&&healthCache.error?5000:30000;
  if(healthCache&&now-healthAt<ttl){
    const ls=ledgerState();
    return{...healthCache,ok:healthCache.ok&&ls.ledgerOk,...ls};}
  if(healthPromise)return healthPromise;
  healthPromise=(async()=>{
    let idx=null,err=null;
    try{idx=await gw(`/indexes/${INDEX}`);}catch(e){err="memory gateway hiccup";}
    healthCache={ok:!err,product:"Rootprint",index:INDEX,model:MODEL,pineconeConnected:!err,
      indexReady:!!(idx&&idx.status&&idx.status.ready),keysOnSprite:keysOnSprite(),sampleData:true,error:err};
    healthAt=Date.now();
    const ls=ledgerState();
    return{...healthCache,ok:healthCache.ok&&ls.ledgerOk,...ls};
  })().finally(()=>{healthPromise=null;});
  return healthPromise;
}
async function searchNs(ns,text){
  const r=await gw(`/indexes/${INDEX}/records/namespaces/${ns}/search`,{method:"POST",
    headers:{"Content-Type":"application/json"},
    body:JSON.stringify({query:{inputs:{text},top_k:3},
      fields:["title","root_cause","severity","program_type","status","date","sample"]})});
  return((r.result&&r.result.hits)||[]).map(h=>({
    id:String(h._id||"unknown"),similarity:strictScore(h._score),
    title:(h.fields&&h.fields.title)||"Untitled memory record",
    root_cause:(h.fields&&h.fields.root_cause)||"",
    severity:(h.fields&&h.fields.severity)||"—",
    program_type:(h.fields&&h.fields.program_type)||"—",
    status:String((h.fields&&h.fields.status)||"none").toLowerCase(),
    date:(h.fields&&h.fields.date)||"—",
    namespace:ns}));
}
function parseVectorCount(v){
  // Fail closed: a missing/NaN count reads as "cap reached", never 0.
  const n=Number(v);
  return Number.isFinite(n)&&n>=0?n:MAX_USER_MEM;
}
async function userMemCount(){
  const s=await gw(`/indexes/${INDEX}/describe_index_stats`,{method:"POST",
    headers:{"Content-Type":"application/json"},body:"{}"});
  const ns=s.namespaces&&s.namespaces.user_logged;
  return ns?parseVectorCount(ns.vectorCount):0;
}
let userMemChain=Promise.resolve(),userMemLocal=null;
function storeUserMemory(row,check){
  // Serialized: TOCTOU / Pinecone stats lag cannot exceed the cap.
  const run=userMemChain.then(async()=>{
  if(userMemLocal===null)userMemLocal=await userMemCount();
  if(userMemLocal>=MAX_USER_MEM)
    return{stored:false,reason:"user memory cap ("+MAX_USER_MEM+") reached"};
  const rec={_id:"UL-"+row.id,text:check.text,
    title:cleanText(check.text.split("\n")[0],120)||"User-logged finding",
    root_cause:cleanText(check.text,300),severity:"—",program_type:"User logged",
    status:"filed",date:new Date().toISOString().slice(0,10),sample:"false"};
  await gw(`/indexes/${INDEX}/records/namespaces/user_logged/upsert`,{method:"POST",
    headers:{"Content-Type":"application/x-ndjson"},body:JSON.stringify(rec)+"\n"});
  userMemLocal++;
  return{stored:true,id:rec._id,namespace:"user_logged",status:"filed"};
  });
  userMemChain=run.catch(()=>{});
  return run;
}
let overrideDay="",overrideCount=0;
function decisionAllowed(checkDecision,decision){
  if(decision===checkDecision)return true;
  return decision==="FILE (OVERRIDE)"&&(checkDecision==="DO NOT FILE"||checkDecision==="WATCH");
}
function takeOverrideQuota(){
  const today=new Date().toISOString().slice(0,10);
  if(today!==overrideDay){overrideDay=today;overrideCount=0;}
  if(overrideCount>=5)return false;
  overrideCount++;return true;
}
function refundOverrideQuota(){
  const today=new Date().toISOString().slice(0,10);
  if(today===overrideDay)overrideCount=Math.max(0,overrideCount-1);
}
function displayMatches(all,det){
  const top=all.slice(0,3);
  if(det&&!top.some(m=>m.id===det.id))top[2]=det;
  return top;
}
const MIME={".html":"text/html; charset=utf-8",".png":"image/png",
  ".webmanifest":"application/manifest+json; charset=utf-8",
  ".js":"text/javascript; charset=utf-8",".json":"application/json; charset=utf-8",
  ".svg":"image/svg+xml; charset=utf-8",".ico":"image/x-icon"};
function serveStatic(req,res,pathname){
  let p;
  try{p=decodeURIComponent(pathname);}catch(e){return send(res,400,{error:"bad path"});}
  if(p.includes("\0")||p.includes("\\"))return send(res,400,{error:"bad path"});
  if(p==="/")p="/index.html";
  const f=path.resolve(PUBLIC_DIR,"."+(p.startsWith("/")?p:"/"+p));
  if(f!==PUBLIC_DIR&&!f.startsWith(PUBLIC_DIR+path.sep))return send(res,404,{error:"not found"});
  let st;try{st=fs.statSync(f);}catch(e){return send(res,404,{error:"not found"});}
  if(!st.isFile())return send(res,404,{error:"not found"});
  // Resolve symlinks: a link inside public/ must not escape PUBLIC_DIR.
  let real;try{real=fs.realpathSync(f);}catch(e){return send(res,404,{error:"not found"});}
  if(real!==PUBLIC_DIR&&!real.startsWith(PUBLIC_DIR+path.sep))return send(res,404,{error:"not found"});
  res.writeHead(200,{"Content-Type":MIME[path.extname(f)]||"application/octet-stream",
    "Cache-Control":"no-cache",...SEC_HEADERS});
  if(req.method==="HEAD")return res.end();
  const stream=fs.createReadStream(real);
  stream.on("error",()=>{if(!res.headersSent)send(res,500,{error:"internal error"});else res.destroy();});
  stream.pipe(res);
}
const server=http.createServer(async(req,res)=>{
  try{
    const u=new URL(req.url,"http://x");
    if(u.pathname==="/api/health"||u.pathname==="/api/ledger"){
      if(req.method!=="GET")return send(res,405,{error:"method not allowed"},{Allow:"GET"});
      if(u.pathname==="/api/health")return send(res,200,await health());
      return send(res,200,{rows:ledgerRows().slice().reverse()});
    }
    if(u.pathname==="/api/check"||u.pathname==="/api/log"){
      if(req.method!=="POST")return send(res,405,{error:"method not allowed"},{Allow:"POST"});
      if(!originOk(req))return send(res,403,{error:"cross-origin request rejected"});
      const j=await readJson(req);
      if(u.pathname==="/api/log"){
        if(!DECISIONS.includes(j.decision))return send(res,400,{error:"decision not allowed"});
        const check=peekCheck(j.checkId);
        if(!check)return send(res,403,{error:"valid checkId required — run Check first"});
        if(!decisionAllowed(check.decision,j.decision))
          return send(res,400,{error:"decision does not match check verdict ("+check.decision+") — run Check again"});
        const isOverride=j.decision==="FILE (OVERRIDE)";
        if(isOverride&&!takeOverrideQuota())
          return send(res,429,{error:"daily override cap reached — demo protection"});
        let row;
        try{
          row=appendLedger({decision:j.decision,
            finding:cleanText(check.text.split("\n")[0],300)||"Untitled finding",
            similarity:check.similarity,topMatch:check.topMatch,
            ...((j.decision==="FILE"||j.decision==="FILE (OVERRIDE)")?{findingHash:findingHash(check.text)}:{})});
        }catch(e){if(isOverride)refundOverrideQuota();throw e;}
        takeCheck(j.checkId); // consume only after the append succeeds
        let memory={stored:false,reason:"only FILE decisions enter user memory"};
        if(j.decision==="FILE"||j.decision==="FILE (OVERRIDE)"){
          try{memory=await storeUserMemory(row,check);}
          catch(e){console.error("user memory upsert failed",e);memory={stored:false,reason:"memory gateway hiccup"};}
        }
        return send(res,200,{row,memory});
      }
      const text=cleanText(j.text,4000);
      if(!text)return send(res,400,{error:"text required"});
      const release=rateGate(req);
      try{
        const exact=exactLoggedMatch(ledgerRows(),text);
        if(exact){
          const det={id:"UL-"+exact.id,similarity:1,title:exact.finding||"User-logged finding",
            root_cause:"Exact same finding text already logged as filed ("+exact.id+"). Ledger exact-match guard; Pinecone memory may still be indexing it.",
            severity:"—",program_type:"User logged",status:"filed",
            date:String(exact.ts||"").slice(0,10)||"—",namespace:"ledger"};
          const reason="Already logged as filed ("+det.id+"). Rootprint remembers this root cause; filing again would duplicate your own report.";
          const checkId=issueCheck({text,similarity:1,topMatch:det.id,decision:"WATCH"});
          return send(res,200,{decision:"WATCH",tier:"Medium",reason,similarity:1,
            determinant:det,matches:[det],
            reasoning:"Exact-match ledger guard: normalized finding text hashes to logged row "+exact.id+" (similarity 1.00, status filed). "+reason,
            model:MODEL,keysOnSprite:keysOnSprite(),sampleData:true,checkId,exactMatch:true});
        }
        await seed();
        const[sample,user]=await Promise.all([searchNs("__default__",text),searchNs("user_logged",text)]);
        const all=[...sample,...user].sort((a,b)=>b.similarity-a.similarity);
        const v=verdict(all);
        const matches=displayMatches(all,v.determinant);
        const det=v.determinant;
        const reasoning=det?`Mechanism comparison: your finding vs ${det.id} "${det.title}" — stored root cause: ${det.root_cause}. Similarity ${v.similarity} from Pinecone ${MODEL}; status ${det.status}. ${v.reason}`:v.reason;
        const checkId=issueCheck({text,similarity:v.similarity,topMatch:det?det.id:null,decision:v.decision});
        return send(res,200,{decision:v.decision,tier:v.tier,reason:v.reason,
          similarity:v.similarity,determinant:det,matches,reasoning,model:MODEL,
          keysOnSprite:keysOnSprite(),sampleData:true,checkId});
      }catch(e){release.refundDay();throw e;}
      finally{release();}
    }
    if(req.method!=="GET"&&req.method!=="HEAD")
      return send(res,405,{error:"method not allowed"},{Allow:"GET, HEAD"});
    return serveStatic(req,res,u.pathname);
  }catch(e){
    if(e&&e.httpCode){if(e.destroyAfter)res.on("finish",()=>req.destroy());return send(res,e.httpCode,{error:e.publicMsg},e.httpCode===413?{Connection:"close"}:undefined);}
    if(e&&e.code==="LEDGER_CORRUPT"){console.error(e);return send(res,500,{error:"ledger unavailable — refusing to append"});}
    if(e&&(e.isGateway||e.code==="INVALID_SCORE")){console.error(e);return send(res,502,{error:"memory gateway hiccup"});}
    console.error(e);
    return send(res,500,{error:"internal error"});
  }
});
if(require.main===module)server.listen(PORT,()=>console.log("rootprint on",PORT));
module.exports={verdict,appendLedger,ledgerRows,keysOnSprite,cleanText,issueCheck,takeCheck,strictScore,decisionAllowed,displayMatches,rateGate,pruneRateMap,rateMap,health,ledgerState,parseVectorCount,normalizeFinding,findingHash,exactLoggedMatch,takeOverrideQuota,refundOverrideQuota,DECISIONS,server};
