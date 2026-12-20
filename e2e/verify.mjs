import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { comparisonFixture, comparisonTools } from './comparison.mjs';

const target = process.argv[2] ?? 'web';
assert(['web','ios','recovery','devices','voice','taste'].includes(target), 'Unknown verification target');
const withBrowsers = target==='web' || target==='devices';
const root = fileURLToPath(new URL('../', import.meta.url));
const proofs = join(root,'var','proof');
await mkdir(proofs,{recursive:true});
const proof = await mkdtemp(join(proofs,`${target}-${Date.now()}-`));
const work = await mkdtemp(join(tmpdir(),'marvin-'));
const db = join(work,'session.db');
const mcp = join(work,'mcp.json');
const effects = [];
const comparisonProof = join(proof,'comparison.json');
const comparison = comparisonFixture(comparisonProof);
const disrupted = new Set(), attempts=[], deviceSpeech=[], removals=[], writes=[];
let deviceURL;
const bridge=createServer(async (req,res)=>{
  try {
    let body='';
    for await(const chunk of req) body+=chunk;
    if(['/api/state','/api/message','/api/investigate'].includes(req.url) &&
        await readFile(join(proof,'deny-request'),'utf8').catch(()=>null)===req.url) {
      return res.writeHead(403,{'Content-Type':'application/json'}).end(JSON.stringify({error:'Check the server token.'}));
    }
    if(req.url==='/api/state') {
      const dropped=disrupted.size && await readFile(join(proof,'drop-receipt'),'utf8').catch(()=>null);
      if(disrupted.has(dropped) || await readFile(join(proof,'offline'),'utf8').catch(()=>null)) {
        return res.writeHead(503).end();
      }
    }
    const response=await fetch(base+req.url,{method:req.method,body:body||undefined,
      headers:{'Content-Type':'application/json'},redirect:'error'});
    const data=Buffer.from(await response.arrayBuffer());
    if(req.url==='/api/message' && JSON.parse(body).botId===await readFile(join(proof,'drop-message'),'utf8').catch(()=>null)) {
      return res.writeHead(502).end();
    }
    if(req.url==='/api/message' && JSON.parse(body).text==='/tool save {"build":86}') {
      writes.push({...JSON.parse(body),status:response.status});
      await writeFile(join(proof,'ios-writes.json'),JSON.stringify({writes,effects:effects.filter(e=>e.build===86)},null,2));
      if(writes.length===1) return res.writeHead(502).end();
    }
    if(req.url==='/api/remove' && JSON.parse(body).kind==='bot') {
      const {id,expectedName,expectedCounts}=JSON.parse(body);
      removals.push({id,expectedName,expectedCounts,status:response.status});
      await writeFile(join(proof,'ios-removals.json'),JSON.stringify(removals,null,2));
    }
    if(req.url==='/api/placement' && response.ok) {
      const {id}=JSON.parse(body);
      const until=Date.now()+10000;
      while(Date.now()<until && await readFile(join(proof,'hold-placement'),'utf8').catch(()=>null)===id) await delay(50);
    }
    if(req.url==='/api/bot' && response.ok && JSON.parse(body).name===await readFile(join(proof,'remove-on-create'),'utf8').catch(()=>null)){
      await api('remove',{kind:'bot',id:JSON.parse(data).id});
    }
    if(req.url==='/api/investigate'){
      const {id}=JSON.parse(body);
      const drop=await readFile(join(proof,'drop-receipt'),'utf8').catch(()=>null)===id && !disrupted.has(id);
      attempts.push({id,status:response.status,drop});
      await writeFile(join(proof,'device-posts.json'),JSON.stringify(attempts,null,2));
      if(drop){
        disrupted.add(id);
        return res.destroy();
      }
      disrupted.delete(id);
    }
    const engine=response.headers.get('x-marvin-voice');
    if(engine) res.setHeader('X-Marvin-Voice',engine);
    if(req.url==='/api/speech' || req.url==='/api/speech/preview'){
      deviceSpeech.push({path:req.url,body:JSON.parse(body),status:response.status,engine,bytes:data.length});
      await writeFile(join(proof,'ios-speech.json'),JSON.stringify(deviceSpeech,null,2));
    }
    res.writeHead(response.status,{'Content-Type':response.headers.get('content-type')||'application/json'}).end(data);
  } catch { res.destroy(); }
});
const bundle = `app.marvin.verify.r${Date.now()}`;
let installed = false;
let server, exited, base, simulator, runner;
const env = { ...process.env, E2E_TELEMETRY_DISABLED:'1' };
for (const key of Object.keys(env)) if (key.startsWith('MARVIN_')) delete env[key];

const source = createServer(async (req,res)=>{
  let raw = '';
  for await (const chunk of req) raw+=chunk;
  const {method,id,params} = JSON.parse(raw);
  if (method === 'notifications/initialized') {
    res.writeHead(202).end();
    return;
  }
  let result = {content:[{type:'text',text:'Approved build 83'}]};
  if (method==='initialize') {
    result = {protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'release',version:'1'}};
  } else if (method==='tools/call' && comparisonTools.includes(params.name)) {
    result = comparison.call(params);
  }
  if (method==='tools/call' && params.name==='save') {
    effects.push(params.arguments);
    if (params.arguments.build === 83) {
      source.emit('committed');
      return;
    }
  }
  const respond = () => res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id,result}));
  if (method === 'tools/call' && params.name === 'release_status' && params.arguments.hold) {
    source.emit('held',respond);
  } else if (method==='tools/call' && params.name==='inspect_build' && target==='ios' &&
    await readFile(join(proof,'drop-receipt'),'utf8').catch(()=>null)) {
    const timer=setTimeout(respond,60000);
    res.once('close',()=>clearTimeout(timer));
  } else respond();
});

async function api(path,body) {
  const req = body ? {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)} : {};
  const response = await fetch(`${base}/api/${path}`,{...req,signal:AbortSignal.timeout(4000)});
  assert.equal(response.status,200,`${path} returned ${response.status}`);
  return response.json();
}

async function waitFor(predicate) {
  const deadline=Date.now()+10000;
  do {
    const state=await api('state');
    if (predicate(state)) return state;
    await delay(50);
  } while (Date.now()<deadline);
  throw new Error(`Missing evidence: ${predicate}`);
}

async function start() {
  server=spawn(join(root,'bin/marvin'),[
    '-listen','127.0.0.1:0','-provider','local','-db',db,'-mcp',mcp,'-build-source','marvin=build_pair'
  ],{env,stdio:['ignore','ignore','pipe']});
  exited=once(server,'exit');
  const ready=await Promise.race([
    once(server.stderr,'data',{signal:AbortSignal.timeout(8000)}).then(([line])=>line.toString()),
    exited.then(()=>{throw new Error('Marvin exited during startup')})
  ]);
  base=ready.match(/Marvin listening on (http:\/\/127\.0\.0\.1:[1-9]\d*)\s*$/)?.[1];
  assert(base,ready);
  assert.notEqual(new URL(base).port,'18787','Refusing the default Marvin port');
  const snapshot=await api('state');
  assert.deepEqual(snapshot.bots.map(b=>[b.id,b.provider]),[['marvin','local'],['scout','local']]);
  assert(snapshot.tools.some(t=>t.name==='release_status'));
  for (const name of comparisonTools) {
    assert(snapshot.tools.some(t=>t.name===name && t.readOnly && !t.computer),`Missing read-only ${name}`);
  }
  const js = await fetch(`${base}/app.js`, {signal:AbortSignal.timeout(4000)});
  assert((await js.text())===await readFile(join(root,'web/app.js'),'utf8'),'Rebuild stale embedded client with make build');
  const doctor = {pid:server.pid,base,provider:'local',bots:snapshot.bots.map(b=>b.id),tools:snapshot.tools.map(t=>t.name),clientMatches:true};
  await writeFile(join(proof,'doctor.json'),JSON.stringify(doctor,null,2));
  console.log(`Ready: ${base} · PID ${server.pid} · local commands · ${snapshot.bots.length} bots`);
}

async function stop(signal='SIGTERM') {
  if (!server) return;
  if (!server.pid) return;
  server.kill(signal);
  await exited;
  server=null;
}

async function recovery() {
  const rule={id:'voice',channel:'voice',botId:'scout',text:'/remember report=brief'};
  const write={id:'write',botId:'marvin',text:'/tool save {"build":83}'};
  await api('message',rule);
  await waitFor(s=>s.memories.some(m=>m.botId==='scout' && m.text==='brief'));
  const {id}=await api('routine',{botId:'scout',name:'Review',text:'/tool release_status {}',enabled:true,due:Date.now()+1200,call:true,every:0});
  const committed=once(source,'committed',{signal:AbortSignal.timeout(8000)});
  await api('message',write);
  await committed;
  await stop('SIGKILL');
  await start();
  await api('message',write);
  await api('message',rule);
  await api('message',{id:'read',botId:'scout',text:'/recall'});
  const state=await waitFor(s=>s.messages.some(m=>m.channel==='call') && s.messages.some(m=>m.jobId==='read' && m.role==='assistant'));
  assert.deepEqual(effects,[{build:83}]);
  assert.equal(state.jobs.find(j=>j.id==='write')?.status,'failed');
  assert.match(state.messages.find(m=>m.jobId==='write' && m.role==='assistant').text,/Check its result/);
  assert.equal(state.messages.filter(m=>m.jobId==='voice').length,2);
  assert.equal(state.messages.find(m=>m.jobId==='read' && m.role==='assistant').text,'report: brief');
  assert.equal(state.memories.filter(m=>m.botId==='marvin').length,0);
  assert.deepEqual(state.messages.filter(m=>m.channel==='call').map(m=>m.text),['Review\nApproved build 83']);
  assert.equal(state.routines.find(r=>r.id===id).enabled,false);
  await writeFile(join(proof,'recovery.json'),JSON.stringify({effects,state},null,2));
  console.log('Recovery: one committed effect, one report, one private rule, no replay.');
}

const sim = (...args) => execFileSync('xcrun',['simctl',...args],{encoding:'utf8'});
const plistValue = (app,key) => execFileSync('plutil',['-extract',key,'raw',join(app,'Info.plist')],{encoding:'utf8'}).trim();
function verifyDestination(app) {
  assert.equal(plistValue(app,'CFBundleIdentifier'),bundle);
  assert.equal(plistValue(app,'MarvinVerificationURL'),deviceURL);
}
function install() {
  const type='com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro';
  const runtimes=JSON.parse(sim('list','runtimes','available','-j')).runtimes;
  const runtime=runtimes.filter(r=>r.isAvailable && r.identifier.includes('.iOS-') &&
    r.supportedDeviceTypes.some(d=>d.identifier===type)).sort((a,b)=>b.version.localeCompare(a.version,'en',{numeric:true}))[0];
  assert.ok(runtime,'Install an iOS runtime supporting iPhone 17 Pro');
  simulator=sim('create',bundle,type,runtime.identifier).trim();
  assert.match(simulator,/^[0-9A-F-]{36}$/i);
  sim('bootstatus',simulator,'-b');
  const out = join(work,'ios');
  const app = join(out,'Build/Products/Debug-iphonesimulator/Marvin.app');
  execFileSync('make',['ios',`BUNDLE=${bundle}`,`IOS_OUT=${out}`],{cwd:root,stdio:'inherit'});
  assert.equal(plistValue(app,'CFBundleIdentifier'),bundle);
  execFileSync('plutil',['-insert','MarvinVerificationURL','-string',deviceURL,join(app,'Info.plist')]);
  execFileSync('codesign',['--force','--sign','-','--timestamp=none',app]);
  execFileSync('codesign',['--verify',app]);
  verifyDestination(app);
  sim('install',simulator,app);
  installed=true;
  verifyDestination(sim('get_app_container',simulator,bundle,'app').trim());
}

for (const sig of ['SIGINT','SIGTERM']) process.once(sig,()=>{
  runner?.kill(sig);
  server?.kill('SIGTERM');
  process.exitCode=1;
});
try {
  source.listen(0,'127.0.0.1');
  await once(source,'listening');
  const tools=['release_status','save',...comparisonTools];
  if (withBrowsers || target==='ios') tools.push('screen_info');
  await writeFile(mcp,JSON.stringify({endpoints:[{
    name:'release',url:`http://127.0.0.1:${source.address().port}/mcp`,
    tools:tools.map(name=>({
      name,upstream:name,readOnly:name!=='save',computer:name==='screen_info',description:'Isolated release fixture'
    }))
  }]}));
  await start();
  await recovery();
  await comparison.seed(api);
  if (target==='taste') {
    const {checkTaste}=await import('./taste.mjs');
    await checkTaste({base,proof,api,waitFor,comparison});
  }
  if (target==='voice') {
    const {checkSpeech}=await import('./speech.mjs');
    await checkSpeech({base,proof,api,waitFor});
  }
  if (withBrowsers) {
    const {checkDevices}=await import('./devices.mjs');
    await checkDevices({base,proof,api,waitFor,source,effects,investigations:comparison.investigations});
  }
  if (target==='web' || target==='ios') {
    if (target==='ios') {
      bridge.listen(0,'127.0.0.1');
      await once(bridge,'listening');
      deviceURL=`http://127.0.0.1:${bridge.address().port}`;
      assert.notEqual(bridge.address().port,18787);
      assert.deepEqual((await (await fetch(deviceURL+'/api/state')).json()).bots,(await api('state')).bots);
      install();
      await writeFile(join(proof,'installation.json'),JSON.stringify({simulator,bundle,MarvinVerificationURL:deviceURL,base},null,2));
    }
    const cwd=join(root,'e2e');
    const output=join('.e2e',basename(proof));
    await mkdir(join(cwd,output),{recursive:true});
    runner=spawn(resolve(cwd,'node_modules/.bin/e2e'),['run','--target',target==='ios'?'ios-iphone-17-pro':'web-desktop'],{
      cwd,env:{...env,MARVIN_URL:base,MARVIN_IOS_BUNDLE:bundle,MARVIN_IOS_DEVICE:simulator,MARVIN_E2E_OUTPUT:output,MARVIN_COMPARISON_PROOF:comparisonProof},stdio:'inherit'
    });
    const [code]=await once(runner,'exit');
    runner=null;
    await rename(join(cwd,output),join(proof,'e2e'));
    assert.equal(code,0,'UI journey failed');
    const report = await readFile(join(proof,'e2e','junit.xml'),'utf8');
    assert.match(report,/<testsuites [^>]*tests="[1-9]\d*" failures="0" errors="0" skipped="0"/);
    assert.match(report,/investigates build 83 from its comparison/);
    if(target==='ios'){
      assert.ok(deviceSpeech.every(r=>r.status===200 && r.engine==='ivona:jacek' && r.bytes>44));
      const previews=deviceSpeech.filter(r=>r.path==='/api/speech/preview');
      assert.equal(previews.length,1);
      assert.deepEqual(previews[0].body,{language:'pl-PL',voice:'ivona:jacek',speed:0.7});
      const replies=deviceSpeech.filter(r=>r.path==='/api/speech');
      const {messages}=await api('state');
      const played=replies.map(({body})=>messages.find(m=>m.role==='assistant' && m.jobId===body.jobId && m.botId===body.botId));
      const reports=played.filter(m=>m?.channel==='call');
      assert.equal(reports.length,2);
      assert.equal(reports[0].jobId,reports[1].jobId);
      assert.equal(played.filter(m=>m?.answer).length,1);
    }
  }
  comparison.verify(await api('state'));
} finally {
  bridge.closeAllConnections();
  bridge.close();
  await stop();
  source.closeAllConnections();
  source.close();
  await rm(work,{recursive:true,force:true});
  try {
    if (installed) sim('uninstall',simulator,bundle);
  } finally {
    if (simulator) {
      try { sim('shutdown',simulator); } finally { sim('delete',simulator); }
    }
    console.log(`Evidence: ${proof}`);
  }
}
