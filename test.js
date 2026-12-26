"use strict";
const assert=require("assert"),fs=require("fs"),os=require("os"),path=require("path"),crypto=require("crypto"),http=require("http");
const SRC=__dirname;
const dir=fs.mkdtempSync(path.join(os.tmpdir(),"rp-"));
fs.copyFileSync(path.join(SRC,"server.js"),path.join(dir,"server.js"));
fs.mkdirSync(path.join(dir,"public","icons"),{recursive:true});
fs.copyFileSync(path.join(SRC,"public","index.html"),path.join(dir,"public","index.html"));
const {verdict,appendLedger,ledgerRows,cleanText,issueCheck,takeCheck,strictScore,decisionAllowed,displayMatches,rateGate,pruneRateMap,rateMap,health,parseVectorCount,findingHash,exactLoggedMatch,takeOverrideQuota,refundOverrideQuota,server}=require(path.join(dir,"server.js"));
let n=0;const ok=(name,fn)=>{fn();n++;console.log("ok -",name);};

// Verdict: determinant scan, fail-closed NaN, case-insensitive status
ok("known-issue determinant",()=>assert.equal(verdict([{id:"KI-1",similarity:0.92,status:"known-issue"}]).decision,"DO NOT FILE"));
ok("published at threshold",()=>assert.equal(verdict([{id:"RP-1",similarity:0.60,status:"Published"}]).decision,"DO NOT FILE"));
ok("watch cannot mask known-issue #2",()=>{
  const v=verdict([{id:"RP-W",similarity:0.72,status:"watch"},{id:"KI-2",similarity:0.69,status:"known-issue"}]);
  assert.equal(v.decision,"DO NOT FILE");assert.equal(v.determinant.id,"KI-2");});
ok("filed high-sim is WATCH already-logged",()=>{
  const v=verdict([{id:"UL-LG-1",similarity:0.99,status:"filed"}]);
  assert.equal(v.decision,"WATCH");assert.match(v.reason,/Already logged/);});
ok("watch band",()=>assert.equal(verdict([{id:"RP-2",similarity:0.40,status:"published"}]).decision,"WATCH"));
ok("file band",()=>assert.equal(verdict([{id:"RP-3",similarity:0.26,status:"published"}]).decision,"FILE"));
ok("empty matches FILE",()=>assert.equal(verdict([]).decision,"FILE"));
ok("NaN score fails closed",()=>assert.throws(()=>verdict([{id:"X",similarity:NaN,status:"published"}]),/invalid similarity/));
ok("missing score fails closed",()=>assert.throws(()=>verdict([{id:"X",status:"published"}]),/invalid similarity/));

// cleanText: bidi/control stripped, code-point truncation
ok("cleanText strips bidi+control",()=>assert.equal(cleanText("a\u202eb\u0007c",300),"a b c"));
ok("cleanText truncates by code point",()=>{
  const s=cleanText("😀".repeat(400),300);assert.equal(Array.from(s).length,300);});

// Ledger hash chain + corrupt fail-closed
ok("ledger chain verifies",()=>{
  appendLedger({decision:"FILE",finding:"f1",similarity:0.2,topMatch:null});
  appendLedger({decision:"WATCH",finding:"f2",similarity:0.5,topMatch:"RP-2"});
  const rows=ledgerRows();assert.equal(rows.length,2);
  assert.equal(rows[0].prev_hash,"GENESIS");assert.equal(rows[1].prev_hash,rows[0].hash);
  for(const r of rows){
    const{hash,...rest}=r;
    assert.equal(crypto.createHash("sha256").update(JSON.stringify({...rest,hash:undefined})).digest("hex"),hash);}
});
ok("corrupt ledger fails closed, never resets",()=>{
  fs.appendFileSync(path.join(dir,"ledger.jsonl"),"{broken\n");
  assert.throws(()=>ledgerRows(),e=>e.code==="LEDGER_CORRUPT");
  assert.throws(()=>appendLedger({decision:"FILE",finding:"x",similarity:0,topMatch:null}),
    e=>e.code==="LEDGER_CORRUPT");
  // repair for HTTP tests below
  const lines=fs.readFileSync(path.join(dir,"ledger.jsonl"),"utf8").split("\n").filter(l=>l&&l!=="{broken");
  fs.writeFileSync(path.join(dir,"ledger.jsonl"),lines.join("\n")+"\n");
  assert.equal(ledgerRows().length,2);
});

// checkId single-use
ok("checkId single-use, replay rejected",()=>{
  const id=issueCheck({text:"t",similarity:0.1,topMatch:null});
  assert.ok(takeCheck(id));assert.equal(takeCheck(id),null);assert.equal(takeCheck("nope"),null);
});

// Client esc/shortHash/codeify extracted from index.html
ok("esc escapes quote, shortHash GENESIS, codeify no nest",()=>{
  const html=fs.readFileSync(path.join(SRC,"public","index.html"),"utf8");
  const grab=name=>{const order=["codeify","shortHash","esc","sim2"];
    const i=html.indexOf("function "+name);assert.ok(i>=0,name);
    const next=order[order.indexOf(name)+1];
    return html.slice(i,html.indexOf("function "+next,i));};
  const esc=eval("("+grab("esc").replace(/^function esc/,"function")+ ")");
  const shortHash=eval("("+grab("shortHash").replace(/^function shortHash/,"function")+")");
  const codeifySrc=grab("codeify").replace(/^function codeify/,"function");
  const codeify=eval("(function(esc){return "+codeifySrc+"})")(esc);
  assert.equal(esc(`<a href='x'>"`),"&lt;a href=&#39;x&#39;&gt;&quot;");
  assert.equal(shortHash("GENESIS"),"GENESIS");
  assert.equal(codeify("updatedAt() and updatedAt"),
    '<span class="code">updatedAt()</span> and <span class="code">updatedAt</span>');
});


ok("null/empty/boolean score fails closed INVALID_SCORE",()=>{
  for(const bad of [null,"",false,undefined,"0.9"])
    assert.throws(()=>strictScore(bad),e=>e.code==="INVALID_SCORE");
  assert.throws(()=>verdict([{id:"X",similarity:null,status:"published"}]),
    e=>e.code==="INVALID_SCORE");});
ok("decision binding: no relabel, override only from DNF/WATCH",()=>{
  assert.equal(decisionAllowed("FILE","FILE"),true);
  assert.equal(decisionAllowed("FILE","DO NOT FILE"),false);
  assert.equal(decisionAllowed("DO NOT FILE","FILE"),false);
  assert.equal(decisionAllowed("DO NOT FILE","FILE (OVERRIDE)"),true);
  assert.equal(decisionAllowed("WATCH","FILE (OVERRIDE)"),true);
  assert.equal(decisionAllowed("FILE","FILE (OVERRIDE)"),false);});
ok("determinant outside top3 inserted into display slot 3",()=>{
  const all=[{id:"A"},{id:"B"},{id:"C"},{id:"KI-9"}];
  assert.deepEqual(displayMatches(all,all[3]).map(m=>m.id),["A","B","KI-9"]);
  assert.deepEqual(displayMatches(all,all[1]).map(m=>m.id),["A","B","C"]);});
ok("rateMap prunes stale IPs and caps size",()=>{
  rateMap.clear();const now=Date.now();
  rateMap.set("old",[now-120000]);rateMap.set("fresh",[now]);
  pruneRateMap(now);
  assert.equal(rateMap.has("old"),false);assert.equal(rateMap.has("fresh"),true);
  for(let i=0;i<600;i++)rateMap.set("ip"+i,[now]);
  pruneRateMap(now);assert.ok(rateMap.size<=500);rateMap.clear();});
ok("vectorCount NaN/missing fails closed to cap",()=>{
  assert.equal(parseVectorCount(NaN),25);
  assert.equal(parseVectorCount(undefined),25);
  assert.equal(parseVectorCount("x"),25);
  assert.equal(parseVectorCount(-1),25);
  assert.equal(parseVectorCount(7),7);
  assert.equal(parseVectorCount(0),0);});
ok("override quota refund restores a slot",()=>{
  for(let i=0;i<5;i++)assert.equal(takeOverrideQuota(),true);
  assert.equal(takeOverrideQuota(),false);
  refundOverrideQuota();
  assert.equal(takeOverrideQuota(),true);
  refundOverrideQuota();});
ok("rateMap LRU: recently active IP survives eviction",()=>{
  rateMap.clear();const now=Date.now();
  for(let i=0;i<500;i++)rateMap.set("ip"+i,[now]);
  // Touch ip0 through the real gate: delete+set moves it to the LRU tail.
  rateGate({headers:{"fly-client-ip":"ip0"},socket:{remoteAddress:"10.0.0.1"}})();
  rateMap.set("newcomer",[now]);
  pruneRateMap(now);
  assert.ok(rateMap.size<=500);
  assert.equal(rateMap.has("ip0"),true);
  assert.equal(rateMap.has("ip1"),false);
  rateMap.clear();});
ok("rateGate ignores spoofed XFF, 429 after 10/min",()=>{
  rateMap.clear();
  const mk=xff=>({headers:{"x-forwarded-for":xff},socket:{remoteAddress:"10.0.0.9"}});
  for(let i=0;i<10;i++)rateGate(mk("1.2.3."+i))();
  assert.throws(()=>rateGate(mk("9.9.9.9")),e=>e.httpCode===429);
  rateMap.clear();});

// HTTP surface
(async()=>{
  await new Promise(r=>server.listen(0,"127.0.0.1",r));
  const base="http://127.0.0.1:"+server.address().port;
  const check=async(name,fn)=>{await fn();n++;console.log("ok -",name);};
  await check("GET /icons 404, server alive",async()=>{
    assert.equal((await fetch(base+"/icons")).status,404);
    assert.equal((await fetch(base+"/icons/")).status,404);
    assert.equal((await fetch(base+"/")).status,200);});
  const rawGet=p=>new Promise((res,rej)=>{
    const req=http.request({host:"127.0.0.1",port:server.address().port,path:p,method:"GET"},
      r=>{r.resume();r.on("end",()=>res(r.statusCode));});
    req.on("error",rej);req.end();});
  await check("raw traversal %2e%2e and /../ rejected, server alive",async()=>{
    assert.equal(await rawGet("/../server.js"),404);
    assert.equal(await rawGet("/%2e%2e/server.js"),404);
    assert.equal(await rawGet("/%2e%2e%2fserver.js"),404);
    assert.equal(await rawGet("/..%5cserver.js"),400);
    assert.equal((await fetch(base+"/")).status,200);});
  await check("GET /%zz 400, server alive",async()=>{
    assert.equal(await rawGet("/%zz"),400);
    assert.equal((await fetch(base+"/")).status,200);});
  await check("security headers present",async()=>{
    const r=await fetch(base+"/");
    assert.equal(r.headers.get("x-content-type-options"),"nosniff");
    assert.equal(r.headers.get("x-frame-options"),"DENY");
    assert.match(r.headers.get("content-security-policy"),/frame-ancestors 'none'/);
    assert.match(r.headers.get("content-type"),/charset=utf-8/);});
  await check("method allowlist 405",async()=>{
    assert.equal((await fetch(base+"/api/health",{method:"DELETE"})).status,405);
    assert.equal((await fetch(base+"/api/check")).status,405);
    assert.equal((await fetch(base+"/index.html",{method:"POST"})).status,405);});
  await check("null/array/invalid body 400, wrong CT 415, oversize 413",async()=>{
    const post=(body,ct)=>fetch(base+"/api/check",{method:"POST",headers:{"Content-Type":ct||"application/json"},body});
    assert.equal((await post("null")).status,400);
    assert.equal((await post("[1]")).status,400);
    assert.equal((await post("{bad")).status,400);
    assert.equal((await post("{}", "text/plain")).status,415);
    assert.equal((await post(JSON.stringify({text:"x".repeat(20000)}))).status,413);});
  await check("log without checkId 403, bad decision 400",async()=>{
    const post=b=>fetch(base+"/api/log",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b)});
    assert.equal((await post({decision:"DO NOT FILE",finding:"fake",similarity:0.99})).status,403);
    assert.equal((await post({decision:"VERIFIED BY FLY.IO",checkId:"x"})).status,400);});
  await check("cross-origin log 403",async()=>{
    const r=await fetch(base+"/api/log",{method:"POST",
      headers:{"Content-Type":"application/json","Origin":"https://evil.example"},
      body:JSON.stringify({decision:"FILE",checkId:"x"})});
    assert.equal(r.status,403);});
  await check("decision mismatch rejected 400, matching decision logs",async()=>{
    const post=b=>fetch(base+"/api/log",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b)});
    const id1=issueCheck({text:"novel finding",similarity:0.2,topMatch:null,decision:"FILE"});
    assert.equal((await post({decision:"DO NOT FILE",checkId:id1})).status,400);
    assert.equal((await post({decision:"FILE",checkId:id1})).status,200); // mismatch does not consume
    const id2=issueCheck({text:"novel finding 2",similarity:0.2,topMatch:null,decision:"FILE"});
    const r=await post({decision:"FILE",checkId:id2});
    assert.equal(r.status,200);const j=await r.json();
    assert.equal(j.row.decision,"FILE");assert.equal(j.memory.stored,false);});
  await check("health survives corrupt ledger: ledgerOk false, keys still reported",async()=>{
    fs.appendFileSync(path.join(dir,"ledger.jsonl"),"{broken\n");
    const h1=await health();
    assert.equal(h1.ledgerOk,false);
    assert.equal(h1.ledgerRows,null);
    assert.equal(typeof h1.keysOnSprite,"number");
    assert.equal(h1.ok,false);
    const lines=fs.readFileSync(path.join(dir,"ledger.jsonl"),"utf8").split("\n").filter(l=>l&&l!=="{broken");
    fs.writeFileSync(path.join(dir,"ledger.jsonl"),lines.join("\n")+"\n");
    const h2=await health();
    assert.equal(h2.ledgerOk,true);
    assert.equal(h2.ledgerRows,ledgerRows().length);});
  await check("index v7: KPI dash on error, full reset, FILE-only toast, honest copy",async()=>{
    const html=fs.readFileSync(path.join(SRC,"public","index.html"),"utf8");
    assert.match(html,/kpiChecked"\)\.textContent="—"/);
    assert.match(html,/kpiBlocked"\)\.textContent="—"/);
    assert.match(html,/kpiHours"\)\.textContent="—"/);
    assert.match(html,/testingTitle"\)\.textContent="—"/);
    assert.match(html,/logBtn"\)\.style\.display="none"/);
    assert.match(html,/overrideBtn"\)\.style\.display="none"/);
    assert.match(html,/isFile&&j\.memory&&j\.memory\.reason/);
    assert.match(html,/m\.length>60\?3600:2400/);
    assert.match(html,/filed \(already logged\)/);
    assert.match(html,/Every decision logged to an append-only hash chain\./);
    assert.match(html,/DETERMINANT/);
    assert.doesNotMatch(html,/Nothing silently deleted/);});
  await check("capture chips parse severity/category live, honest unknowns",async()=>{
    const html=fs.readFileSync(path.join(SRC,"public","index.html"),"utf8");
    const i=html.indexOf("function parseChips");assert.ok(i>=0);
    const parseChips=eval("("+html.slice(i,html.indexOf("\nfunction updateChips",i)).replace(/^function parseChips/,"function")+")");
    assert.deepEqual(parseChips("SEVERITY: High\nAFFECTED: TimelockController.executeBatch"),
      {sev:"HIGH",cat:"GOVERNANCE"});
    assert.deepEqual(parseChips("severity: critical\noracle stale price in liquidate()"),
      {sev:"CRITICAL",cat:"LENDING"});
    assert.deepEqual(parseChips("SEVERITY: Medium\nbridge relay replay"),{sev:"MEDIUM",cat:"BRIDGE"});
    assert.deepEqual(parseChips("some novel bug with no labels"),{sev:null,cat:null});
    assert.deepEqual(parseChips(""),{sev:null,cat:null});
    assert.match(html,/id="sevChip">SEV: —/);
    assert.match(html,/id="catChip" style="display:none"/);
    assert.doesNotMatch(html,/<span class="chip meta-chip">SEV: HIGH<\/span>/);
    assert.match(html,/function autoResize\(\)\{[^}]*updateChips\(\);\}/);});
  await check("exact-match guard: normalized hash, FILE rows only, DUPLICATE RISK label",async()=>{
    const t="FINDING TITLE: Novel thing\nSEVERITY: Medium\nROOT CAUSE: Xyzzy plover.";
    const h=findingHash(t);
    assert.equal(h,findingHash(" finding title novel thing severity medium root cause xyzzy plover "));
    assert.notEqual(h,findingHash(t+" changed"));
    const rows=[{id:"LG-0001",decision:"WATCH",findingHash:h},
      {id:"LG-0002",decision:"FILE",findingHash:h,finding:"Novel thing"}];
    assert.equal(exactLoggedMatch(rows,t).id,"LG-0002");
    assert.equal(exactLoggedMatch(rows.slice(0,1),t),null);
    assert.equal(exactLoggedMatch(rows,"totally different finding"),null);
    const html=fs.readFileSync(path.join(SRC,"public","index.html"),"utf8");
    assert.match(html,/DUPLICATE RISK/);
    assert.match(html,/Duplicate risk — not finding severity/);
    assert.doesNotMatch(html,/RISK TIER/);
    const sw=fs.readFileSync(path.join(SRC,"public","sw.js"),"utf8");
    assert.match(sw,/rootprint-pwa-v9/);});
  await check("loadLedger checks r.ok (never shows 0 on corrupt)",async()=>{
    const html=fs.readFileSync(path.join(SRC,"public","index.html"),"utf8");
    assert.match(html,/loadLedger[\s\S]*?if\(!r\.ok\)throw/);
    assert.match(html,/refusing to show 0/);});
  server.close();
  console.log(`rootprint tests ${n}/${n} PASS`);
})().catch(e=>{console.error(e);process.exit(1);});
